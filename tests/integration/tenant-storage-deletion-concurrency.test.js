const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { assertLoopbackOnly } = require('../../scripts/ops/ci/cloud-pool-db-local');

test('a worker cannot race a reclaim, ownership quarantine or path reservation', async () => {
  const { DATABASE_URL } = process.env;
  if (!DATABASE_URL) throw new Error('DATABASE_URL is required for queue concurrency');
  assertLoopbackOnly({ DATABASE_URL }, 'tenant storage lease fixture');
  const writer = new Client({ connectionString: DATABASE_URL });
  const worker = new Client({ connectionString: DATABASE_URL });
  const org = randomUUID();
  const id = randomUUID();
  const key = org + '/race';
  const original = randomUUID();
  const replacement = randomUUID();
  const authorize = token => worker.query(
    'SELECT api.tenant_storage_authorize_deletion_v1($1,$2) AS allowed', [id, token],
  );
  const acknowledge = token => worker.query(
    'SELECT api.tenant_storage_record_deletion_v1($1,$2,true) AS accepted', [id, token],
  );
  const register = () => worker.query(
    "SELECT public.register_storage_object_ownership_v1('labels',$1,$2,'artifacts',$3)", [key, org, randomUUID()],
  );

  await writer.connect();
  try {
    await worker.connect();
    await worker.query("SET lock_timeout = '200ms'");
    await writer.query('BEGIN');
    await writer.query("SET LOCAL app.organization_onboarding_source = 'provision_demo_accounts_v1'");
    await writer.query("INSERT INTO public.organizations(id,name,slug) VALUES ($1,'Storage race',$2)", [org, 'race-' + org]);
    await writer.query("INSERT INTO public.organization_lifecycle(organization_id,status) VALUES ($1,'closed')", [org]);
    await writer.query('COMMIT');

    // A first registration racing the very first enqueue must see the
    // reservation after the closed tenant row is released.
    await writer.query('BEGIN');
    await writer.query('SELECT public.tenant_storage_enqueue_v1($1)', [org]);
    await expect(register()).rejects.toMatchObject({ code: '55P03' });
    await writer.query('COMMIT');
    await expect(register()).rejects.toMatchObject({ code: '42501', message: 'storage_path_reserved_for_erasure' });

    // Seed the post-Storage boundary without issuing any Storage request.
    // The transaction replacing the lease is held open across both RPCs.
    await writer.query(
      `INSERT INTO public.tenant_storage_deletion_ledger_v1
        (id,organization_id,bucket_id,object_name,status,attempts,lease_token,lease_until,next_attempt_at,delete_authorized_at)
       VALUES ($1,$2,'labels',$3,'processing',1,$4,'-infinity','-infinity',clock_timestamp())`,
      [id, org, key, original],
    );
    await writer.query('BEGIN');
    await writer.query(
      `UPDATE public.tenant_storage_deletion_ledger_v1
       SET lease_token=$2, attempts=2, lease_until='infinity',next_attempt_at='infinity',delete_authorized_at=NULL
       WHERE id=$1`, [id, replacement],
    );
    await expect(authorize(original)).rejects.toMatchObject({ code: '55P03' });
    await expect(acknowledge(original)).rejects.toMatchObject({ code: '55P03' });
    await writer.query('COMMIT');
    expect((await authorize(original)).rows).toEqual([{ allowed: false }]);
    expect((await acknowledge(original)).rows).toEqual([{ accepted: false }]);
    expect((await writer.query(
      'SELECT status,lease_token FROM public.tenant_storage_deletion_ledger_v1 WHERE id=$1', [id],
    )).rows).toEqual([{ status: 'processing', lease_token: replacement }]);

    await writer.query('BEGIN');
    await writer.query(
      "INSERT INTO public.storage_object_ambiguity_v1(bucket_id,object_name,organization_id) VALUES ('labels',$1,$2)",
      [key, org],
    );
    await expect(authorize(replacement)).rejects.toMatchObject({ code: '55P03' });
    await writer.query('COMMIT');
    expect((await authorize(replacement)).rows).toEqual([{ allowed: false }]);
    expect((await writer.query(
      'SELECT status,lease_token,last_error FROM public.tenant_storage_deletion_ledger_v1 WHERE id=$1', [id],
    )).rows).toEqual([{ status: 'dead', lease_token: null, last_error: 'ambiguous' }]);
  } finally {
    try {
      await writer.query('ROLLBACK');
      await writer.query('DELETE FROM public.tenant_storage_deletion_ledger_v1 WHERE id=$1', [id]);
      await writer.query('DELETE FROM public.tenant_storage_requests_v1 WHERE organization_id=$1', [org]);
      await writer.query('DELETE FROM public.organizations WHERE id=$1', [org]);
    } finally {
      await Promise.all([worker.end(), writer.end()]);
    }
  }
});
