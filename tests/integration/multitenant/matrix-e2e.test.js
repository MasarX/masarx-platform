const { randomUUID } = require('node:crypto');
const { Pool } = require('pg');
const {
  assertDatabaseUrl,
  grantSelectRecursive,
  ensureSettingsCategoryContract,
  createUser,
  setAuthContext,
} = require('../helpers/tenant-utils');

const ORG_COUNT = 3;
const CLIENT_COUNT = 3;
const SENDER_COUNT = 3;
const WORKFLOW_COUNT = 4;
const TEST_RUN_PREFIX = `matrix-${randomUUID()}`;

// The integration bootstrap has already applied JEST_TIMEOUT. Keep a shorter
// caller deadline for both provisioning hooks and the isolation case.
const runnerTimeout = Number(process.env.JEST_TIMEOUT);
const hasShorterDeadline = Number.isSafeInteger(runnerTimeout)
  && runnerTimeout > 0 && runnerTimeout < 60_000;
if (!hasShorterDeadline) {
  jest.setTimeout(60_000);
}

async function provisionMatrix(client) {
  const matrix = [];
  const settings = [];
  const workflows = [];

  for (let orgIndex = 0; orgIndex < ORG_COUNT; orgIndex += 1) {
    const org = { id: randomUUID(), name: `Matrix Org ${orgIndex}`, clients: [] };
    matrix.push(org);
    const tenantValue = { scope: 'tenant', org_index: orgIndex };
    settings.push({ id: org.id, value: tenantValue });

    for (let clientIndex = 0; clientIndex < CLIENT_COUNT; clientIndex += 1) {
      const entry = {
        id: randomUUID(), organization_id: org.id,
        name: `${org.name} Client ${clientIndex}`, senders: [],
      };
      org.clients.push(entry);
      const clientValue = { ...tenantValue, scope: 'client', client_index: clientIndex };
      settings.push({ id: entry.id, value: clientValue });

      for (let senderIndex = 0; senderIndex < SENDER_COUNT; senderIndex += 1) {
        const key = `${orgIndex}-${clientIndex}-${senderIndex}`;
        const sender = { id: randomUUID(), client_id: entry.id, name: `Matrix Sender ${key}` };
        entry.senders.push(sender);
        settings.push({ id: sender.id, value: { ...clientValue, scope: 'sender', sender_index: senderIndex } });

        for (let workflowIndex = 0; workflowIndex < WORKFLOW_COUNT; workflowIndex += 1) {
          const name = `${TEST_RUN_PREFIX}-${key}-wf-${workflowIndex}`;
          workflows.push({
            id: randomUUID(), name, scope_id: sender.id, checksum: `checksum-${key}-${workflowIndex}`,
            metadata: {
              scenario: 'matrix', org_index: orgIndex, client_index: clientIndex,
              sender_index: senderIndex, workflow_index: workflowIndex, base_name: name,
            },
          });
        }
      }
    }
  }

  const clients = matrix.flatMap((org) => org.clients);
  const senders = clients.flatMap((entry) => entry.senders);

  // All IDs are fresh. Insert parents before children in the same rollback transaction.
  await client.query(
    `INSERT INTO organizations (id, name, slug, default_settings)
     SELECT id, name, 'org-' || id, '{}'::jsonb
     FROM jsonb_to_recordset($1) AS org(id uuid, name text)`,
    [JSON.stringify(matrix, ['id', 'name'])],
  );
  await client.query(
    `INSERT INTO clients (id, organization_id, name, slug, settings_override)
     SELECT id, organization_id, name, 'client-' || id, '{}'::jsonb
     FROM jsonb_to_recordset($1) AS c(id uuid, organization_id uuid, name text)`,
    [JSON.stringify(clients, ['id', 'organization_id', 'name'])],
  );
  await client.query(
    `INSERT INTO senders (id, client_id, name, settings_override)
     SELECT id, client_id, name, '{}'::jsonb
     FROM jsonb_to_recordset($1) AS s(id uuid, client_id uuid, name text)`,
    [JSON.stringify(senders)],
  );

  await ensureSettingsCategoryContract(client, 'matrix_policy');
  const versions = await client.query(
    `INSERT INTO settings_versions
       (category, scope_type, scope_id, scope_hash, version, value, schema_version,
        change_reason, approved_at, effective_from)
     SELECT 'matrix_policy', value->>'scope', id, id, 1, value, 1,
            'integration-test', clock_timestamp(), clock_timestamp()
     FROM jsonb_to_recordset($1) AS policy(id uuid, value jsonb)
     RETURNING id, scope_type, scope_id, value`,
    [JSON.stringify(settings)],
  );
  const policies = await client.query(
    `INSERT INTO settings
       (category, scope_type, scope_id, scope_hash, settings_version_id, cached_value, last_updated)
     SELECT 'matrix_policy', scope_type, scope_id, scope_id, id, value, clock_timestamp()
     FROM jsonb_to_recordset($1) AS v(id uuid, scope_type text, scope_id uuid, value jsonb)`,
    [JSON.stringify(versions.rows)],
  );
  expect(policies.rowCount).toBe(ORG_COUNT + clients.length + senders.length);

  await client.query(
    `INSERT INTO workflow_templates (id, name, description, version, status, scope_type, scope_id, steps_checksum)
     SELECT id, name, 'Matrix workflow ' || name, 1, 'active', 'sender', scope_id, checksum
     FROM jsonb_to_recordset($1) AS w(id uuid, name text, scope_id uuid, checksum text)`,
    [JSON.stringify(workflows)],
  );
  // Keep step insertion separate so the checksum trigger sees every parent template.
  const steps = await client.query(
    `INSERT INTO workflow_template_steps
       (workflow_template_id, sequence_order, operation_name, transition_condition,
        handler_key, handler_version, metadata, enabled)
     SELECT id, 1, 'workflow_control', 'always', 'workflow_control', 'v1', metadata, true
     FROM jsonb_to_recordset($1) AS w(id uuid, metadata jsonb)`,
    [JSON.stringify(workflows)],
  );
  expect(steps.rowCount).toBe(workflows.length);
  return matrix;
}

describe('Multi-tenant workflow matrix', () => {
  const pool = new Pool({ connectionString: assertDatabaseUrl('Multi-tenant workflow matrix') });
  let client;

  beforeAll(async () => {
    const connection = await pool.connect();
    await connection.query('SELECT 1');
    connection.release();
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    client = await pool.connect();
    await client.query('BEGIN');
    await grantSelectRecursive(client, 'organizations');
    await grantSelectRecursive(client, 'clients');
    await grantSelectRecursive(client, 'senders');
    await grantSelectRecursive(client, 'workflow_templates');
    await grantSelectRecursive(client, 'workflow_template_steps');
    await grantSelectRecursive(client, 'settings');
    await grantSelectRecursive(client, 'settings_versions');
  });

  afterEach(async () => {
    if (client) {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('provisions workflow matrix with scoped overrides and enforces RLS isolation', async () => {
    const matrix = await provisionMatrix(client);

    const totalTemplates = WORKFLOW_COUNT * ORG_COUNT * CLIENT_COUNT * SENDER_COUNT;
    const totalSenderSettings = ORG_COUNT * CLIENT_COUNT * SENDER_COUNT;

    const [{ count: templateCount }] = (
      await client.query(
        `SELECT COUNT(*)::int AS count
           FROM workflow_templates
          WHERE scope_type = 'sender'
            AND name LIKE $1`,
        [`${TEST_RUN_PREFIX}%`]
      )
    ).rows;
    expect(templateCount).toBe(totalTemplates);

    const [{ count: senderSettings }] = (
      await client.query(
        `
        SELECT COUNT(*)::int AS count
        FROM settings
        WHERE category = 'matrix_policy'
          AND scope_type = 'sender'
        `
      )
    ).rows;
    expect(senderSettings).toBe(totalSenderSettings);

    const userOrg0 = await createUser(client, matrix[0].id, 'matrix-org0@example.com');
    const userOrg1 = await createUser(client, matrix[1].id, 'matrix-org1@example.com');

    const senderIdsOrg0 = matrix[0].clients.flatMap((entry) =>
      entry.senders.map((sender) => sender.id)
    );

    const { rows: preAuthSettings } = await client.query(
      `
        SELECT scope_id
          FROM settings
         WHERE category = 'matrix_policy'
           AND scope_type = 'sender'
           AND scope_id = ANY($1::uuid[])
      `,
      [senderIdsOrg0]
    );
    expect(preAuthSettings).toHaveLength(senderIdsOrg0.length);

    await setAuthContext(client, userOrg0);

    const [{ count: accessibleTemplateCount }] = (
      await client.query(
        `
          SELECT COUNT(*)::int AS count
          FROM workflow_templates
          WHERE scope_type = 'sender'
            AND scope_id = ANY($1::uuid[])
            AND name LIKE $2
        `,
        [senderIdsOrg0, `${TEST_RUN_PREFIX}%`]
      )
    ).rows;
    expect(accessibleTemplateCount).toBe(WORKFLOW_COUNT * senderIdsOrg0.length);

    const senderSettingsRows = (
      await client.query(
        `
          SELECT (cached_value->>'sender_index')::int AS sender_index,
                 cached_value->>'scope' AS scope_label
          FROM settings
          WHERE category = 'matrix_policy'
            AND scope_type = 'sender'
            AND scope_id = ANY($1::uuid[])
          ORDER BY sender_index
        `,
        [senderIdsOrg0]
      )
    ).rows;
    expect(senderSettingsRows).toHaveLength(0);

    const senderIdsOrg1 = matrix[1].clients.flatMap((entry) =>
      entry.senders.map((sender) => sender.id)
    );
    const crossOrgTemplates = (
      await client.query(
        `
          SELECT id
          FROM workflow_templates
          WHERE scope_id = ANY($1::uuid[])
        `,
        [senderIdsOrg1]
      )
    ).rows;
    expect(crossOrgTemplates).toHaveLength(0);

    await client.query('RESET ROLE');
    await setAuthContext(client, userOrg1);
    const clientIdsOrg0 = matrix[0].clients.map((entry) => entry.id);
    const blockedSenders = (
      await client.query(
        `
          SELECT id
          FROM senders
          WHERE client_id = ANY($1::uuid[])
        `,
        [clientIdsOrg0]
      )
    ).rows;
    expect(blockedSenders).toHaveLength(0);

    await client.query('RESET ROLE');
    const { rows: serviceRoleSettings } = await client.query(
      `
        SELECT (cached_value->>'sender_index')::int AS sender_index,
               cached_value->>'scope' AS scope_label
        FROM settings
        WHERE category = 'matrix_policy'
          AND scope_type = 'sender'
          AND scope_id = ANY($1::uuid[])
        ORDER BY sender_index
      `,
      [senderIdsOrg0]
    );
    expect(serviceRoleSettings).toHaveLength(senderIdsOrg0.length);
    serviceRoleSettings.forEach((row) => {
      expect(row.scope_label).toBe('sender');
      expect(row.sender_index).toBeGreaterThanOrEqual(0);
      expect(row.sender_index).toBeLessThan(SENDER_COUNT);
    });

    const [{ unique_checksums: uniqueChecksums }] = (
      await client.query(
        `
          SELECT COUNT(*)::int AS unique_checksums
          FROM (
            SELECT DISTINCT steps_checksum
            FROM workflow_templates
            WHERE scope_type = 'sender'
              AND name LIKE $1
          ) AS checksums
        `,
        [`${TEST_RUN_PREFIX}%`]
      )
    ).rows;
    expect(uniqueChecksums).toBe(totalTemplates);
  });
});
