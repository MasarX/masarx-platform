const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { Client } = require('pg');
const { assertLoopbackOnly } = require('../../scripts/ops/ci/cloud-pool-db-local');

test('upgrading a legacy ledger retires permits without guessing payloads or rewriting receipts', async () => {
  const { DATABASE_URL } = process.env;
  if (!DATABASE_URL) throw new Error('DATABASE_URL is required for the Storage upgrade rehearsal');
  assertLoopbackOnly({ DATABASE_URL }, 'tenant storage upgrade fixture');
  const migration = readFileSync(join(__dirname, '../../supabase/migrations/20270101071408_tenant_storage_payload_version_v1.sql'), 'utf8');
  const body = migration.match(/^BEGIN;\s*([\s\S]+?)\s*COMMIT;\s*$/);
  expect(body).not.toBeNull();
  expect(body[1]).not.toMatch(/^\s*(COMMIT|ROLLBACK)\b/im);

  const db = new Client({ connectionString: DATABASE_URL });
  const org = randomUUID();
  const object = randomUUID();
  const token = randomUUID();
  const version = randomUUID();
  const key = org + '/processing';
  await db.connect();
  try {
    await db.query("BEGIN; SET LOCAL app.organization_onboarding_source = 'provision_demo_accounts_v1'");
    await db.query("INSERT INTO public.organizations(id,name,slug) VALUES ($1,'Upgrade',$2)", [org, 'upgrade-' + org]);
    await db.query("INSERT INTO public.organization_lifecycle(organization_id,status) VALUES ($1,'closed')", [org]);
    await db.query("INSERT INTO storage.buckets(id,name,public) VALUES ('labels','labels',false) ON CONFLICT DO NOTHING");
    await db.query("INSERT INTO storage.objects(id,bucket_id,name,version) VALUES ($1,'labels',$2,$3)", [object, key, version]);
    await db.query(`INSERT INTO public.tenant_storage_requests_v1(organization_id,closed_at,requested_by,request_reason,next_run_at,scan_complete)
      SELECT organization_id,changed_at,$2,'Synthetic consent',now(),true FROM public.organization_lifecycle WHERE organization_id=$1`,
      [org, randomUUID()]);

    // Move the new fields aside inside this rollback to exercise the real upgrade on the original ledger and constraints.
    await db.query(`ALTER TABLE public.tenant_storage_deletion_ledger_v1 RENAME COLUMN object_version TO saved_version;
      ALTER TABLE public.tenant_storage_deletion_ledger_v1 RENAME COLUMN object_version_captured TO saved_capture;
      ALTER INDEX public.tenant_storage_unverified_receipts_v1 RENAME TO saved_receipts`);
    await db.query(`INSERT INTO public.tenant_storage_deletion_ledger_v1
        (organization_id,bucket_id,object_name,object_id,status,attempts,lease_token,lease_until,delete_authorized_at,deleted_at,last_error)
      SELECT $1::uuid,'labels',$1::text || '/' || state,CASE WHEN state='processing' THEN $2::uuid ELSE gen_random_uuid() END,
        state,1,CASE WHEN state='processing' THEN $3::uuid END,CASE WHEN state='processing' THEN 'infinity'::timestamptz END,
        CASE WHEN state='processing' THEN now() END,CASE WHEN state='deleted' THEN now() END,
        CASE WHEN state='dead' THEN 'ambiguous' END
      FROM unnest(ARRAY['processing','pending','failed','deleted','dead']) state`, [org, object, token]);
    await db.query(body[1]);
    const { rows } = await db.query(`SELECT split_part(object_name,'/',2) AS prior,status,last_error,
        object_id,object_version,object_version_captured,lease_token,lease_until,delete_authorized_at,deleted_at = now() AS retained
      FROM public.tenant_storage_deletion_ledger_v1 WHERE organization_id=$1`, [org]);
    expect(rows).toHaveLength(5);
    for (const row of rows) {
      expect(row).toMatchObject({
        object_version: null, object_version_captured: false, lease_token: null, lease_until: null, delete_authorized_at: null,
      });
      if (row.prior === 'deleted') expect(row).toMatchObject({ status: 'deleted', retained: true, last_error: null });
      else if (row.prior === 'dead') expect(row).toMatchObject({ status: 'dead', last_error: 'ambiguous' });
      else expect(row).toMatchObject({ status: 'dead', last_error: 'unverified_version' });
    }
    expect(rows.find(row => row.prior === 'processing').object_id).toBe(object);
    expect((await db.query('SELECT version FROM storage.objects WHERE id=$1', [object])).rows).toEqual([{ version }]);
  } finally {
    try {
      await db.query('ROLLBACK');
    } finally {
      await db.end();
    }
  }
});
