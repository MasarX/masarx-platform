const { createHash, randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { createClient } = require('@supabase/supabase-js');
const { assertLoopbackOnly } = require('../../../scripts/ops/ci/cloud-pool-db-local');
const { getIntegrationFixtureProfile } = require('../helpers/integration-fixtures');

const bucket = 'fieldops-evidence';
const documentBytes = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PkS9GQAAAABJRU5ErkJggg==',
  'base64',
);

test('an applicant can return a requested document and read the committed receipt', async () => {
  const { DATABASE_URL, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
  if (!DATABASE_URL || !SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error('Document return integration requires the isolated database, Edge and Storage stack');
  }
  assertLoopbackOnly({ DATABASE_URL, SUPABASE_URL }, 'driver document fixture');
  const db = new Client({ connectionString: DATABASE_URL });
  const base = new URL(SUPABASE_URL);
  const storage = createClient(base.origin, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  }).storage;

  const requestId = randomUUID();
  const retryKey = randomUUID();
  const post = (body) => fetch(new URL('/functions/v1/driver-application-documents', base), {
    method: 'POST',
    redirect: 'error',
    headers: { origin: base.origin, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  await db.connect();
  try {
    const { slug } = getIntegrationFixtureProfile().organizations.alpha;
    const { rows: [application] } = await db.query(
      `INSERT INTO public.marketplace_participant_requests (
         id, requested_organization_id, requested_participant_type_key, email, full_name,
         organization_name, status, reviewed_at, decision_metadata
       )
       SELECT $1, id, 'freelancer_driver', $2, 'Synthetic applicant',
              'Synthetic carrier', 'pending', now(), $3
       FROM public.organizations WHERE slug = $4
       RETURNING public_status_token`,
      [requestId, `applicant-${requestId}@example.invalid`, {
        request_additional_docs: true, requested_documents: ['license'],
      }, slug],
    );
    if (!application) throw new Error('Expected a hosted marketplace organization fixture');
    const token = application.public_status_token;
    const response = await post({
      token,
      retry_key: retryKey,
      documents: [{
        type: 'license',
        file_name: 'evidence.png',
        content_type: 'image/png',
        base64: documentBytes.toString('base64'),
      }],
    });
    expect(response.status).toBe(200);
    const receipt = await response.json();
    expect(receipt).toMatchObject({
      ok: true,
      status: 'pending',
      application_state: 'documents_resubmitted',
      submitted_document_count: 1,
      missing_document_count: 0,
      attempt_id: expect.any(String),
    });

    const readback = await post({ token, retry_key: retryKey, mode: 'readback' });
    expect(readback.status).toBe(200);
    await expect(readback.json()).resolves.toEqual(receipt);

    const { rows: [saved] } = await db.query(
      'SELECT verification_documents FROM public.marketplace_participant_requests WHERE id = $1',
      [requestId],
    );
    expect(saved.verification_documents).toMatchObject([{
      type: 'license',
      status: 'submitted',
      attempt_id: receipt.attempt_id,
      sha256: createHash('sha256').update(documentBytes).digest('hex'),
      storage_bucket: bucket,
      storage_key: expect.any(String),
    }]);
    const { data: object, error } = await storage.from(bucket).download(saved.verification_documents[0].storage_key);
    if (error) throw error;
    expect(Buffer.from(await object.arrayBuffer())).toEqual(documentBytes);
  } finally {
    try {
      const { rows } = await db.query(
        `SELECT doc->>'storage_key' AS key
         FROM public.driver_application_document_attempts a
         CROSS JOIN LATERAL jsonb_array_elements(a.manifest) doc
         WHERE a.request_id = $1 AND doc->>'storage_bucket' = $2`,
        [requestId, bucket],
      );
      if (rows.length) {
        const { error } = await storage.from(bucket).remove(rows.map(({ key }) => key));
        if (error) throw error;
      }
    } finally {
      try {
        await db.query(
          'DELETE FROM public.marketplace_events WHERE resource_type = $1 AND resource_id = $2',
          ['marketplace_participant_request', requestId],
        );
        await db.query(
          'DELETE FROM public.decision_log WHERE resource_type = $1 AND resource_id = $2',
          ['marketplace_participant_request', requestId],
        );
        await db.query('DELETE FROM public.driver_application_document_attempts WHERE request_id = $1', [requestId]);
        await db.query('DELETE FROM public.marketplace_participant_requests WHERE id = $1', [requestId]);
      } finally {
        await db.end();
      }
    }
  }
});
