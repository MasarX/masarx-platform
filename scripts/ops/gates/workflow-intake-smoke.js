#!/usr/bin/env node
/**
 * workflow-intake-smoke.js
 *
 * Post-deploy smoke for shared environments (stg/prod-safe):
 * - Checks readiness on the selected connection before starting the transaction.
 * - Executes a minimal webhook intake roundtrip via workflow_intake_webhook().
 * - Uses a transaction and ROLLBACK to avoid persistent writes.
 */
/* eslint-disable no-console */
const { Client } = require('pg');
const { randomUUID } = require('crypto');
const { loadEnv } = require('../../utils/load-env');
const { parsePositiveInt, resolveDsnCandidates } = require('../db-connect-smoke');

loadEnv();

async function runWorkflowIntakeSmoke({
  env = process.env,
  clientFactory = (config) => new Client(config),
  uuidFactory = randomUUID,
  logger = console,
} = {}) {
  // Keep shared route ordering and policy, but let the one bounded connection resolve DNS.
  const [candidate] = await resolveDsnCandidates({
    env,
    ensureIpv4HostnameFn: dsn => dsn,
    ensureHostaddrFn: dsn => dsn,
  });
  if (!candidate) throw new Error('Missing eligible workflow-intake-smoke connection string');

  const timeoutMs = parsePositiveInt(env.DB_CONNECT_TIMEOUT_MS || env.DB_SMOKE_TIMEOUT_MS, 10000);
  const client = clientFactory({
    connectionString: candidate.dsn,
    connectionTimeoutMillis: timeoutMs,
    query_timeout: timeoutMs,
  });
  try {
    await client.connect();
    await client.query('SELECT 1');
    const ack = await checkIntake(client, uuidFactory);
    logger.log?.(
      `[workflow-intake-smoke] OK ack.status=${ack.status} response_mode=${ack.response_mode || '<none>'}`,
    );
    return { attempts: 1, candidateName: candidate.name };
  } finally {
    await client.end();
  }
}

async function checkIntake(client, uuidFactory) {
  await client.query('BEGIN');
  let ack;
  let failure;
  try {
    const organizationId = uuidFactory();
    const clientId = uuidFactory();
    const mappingId = uuidFactory();
    const sourceId = uuidFactory();

    const orgSlug = `ci-gate-org-${organizationId.slice(0, 8)}`;
    const clientSlug = `ci-gate-client-${clientId.slice(0, 8)}`;
    const sourceIdentifier = `ci-gate-source-${sourceId.slice(0, 8)}`;
    const token = `ci-gate-${uuidFactory()}`;

    await client.query(
      `INSERT INTO organizations (id, name, slug, timezone, locale, billing_status)
       VALUES ($1::uuid, 'CI Gate Org', $2::text, 'Asia/Riyadh', 'en-US', 'active')`,
      [organizationId, orgSlug],
    );

    await client.query(
      `INSERT INTO clients (id, organization_id, name, slug, sla_tier, status)
       VALUES ($1::uuid, $2::uuid, 'CI Gate Client', $3::text, 'standard', 'active')`,
      [clientId, organizationId, clientSlug],
    );

    await client.query(
      `INSERT INTO mapping_configs (id, mapping_type, mapping_key, mapping_config, mapping_version, notes)
       VALUES ($1::uuid, 'webhook_inbound', $2::text, '{}'::jsonb, 1, 'CI gate mapping')`,
      [mappingId, `ci-gate-${Date.now()}`],
    );

    await client.query(
      `INSERT INTO webhook_sources (
         id, organization_id, source_identifier, name, provider_type,
         auth_token, mapping_config_id, enabled
       ) VALUES (
         $1::uuid, $2::uuid, $3::text, 'CI Gate Source', 'provider',
         $4::text, $5::uuid, TRUE
       )`,
      [sourceId, organizationId, sourceIdentifier, token, mappingId],
    );

    const payload = {
      event: { id: `evt-${uuidFactory()}`, type: 'shipment.created' },
      data: { smoke: true },
    };
    const rawBody = JSON.stringify(payload);

    const { rows } = await client.query(
      `SELECT workflow_intake_webhook($1::text, '{}'::jsonb, $2::text, $3::jsonb) AS ack`,
      [token, rawBody, JSON.stringify(payload)],
    );

    ack = rows[0]?.ack || null;
    const status = Number(ack?.status);
    if (!Number.isFinite(status)) {
      throw new Error(
        `Invalid/missing ack.status from workflow_intake_webhook (got: ${JSON.stringify(ack)})`,
      );
    }

    // Global default intake should accept with 202 when only global policy applies.
    if (status !== 202) {
      throw new Error(`Unexpected ack.status=${status}; expected 202. ack=${JSON.stringify(ack)}`);
    }
  } catch (error) {
    failure = error;
  }

  try {
    await client.query('ROLLBACK');
  } catch (error) {
    const original = failure ? `${failure.message}. ` : '';
    throw new Error(`${original}Rollback failed: ${error.message}`);
  }
  if (failure) throw failure;
  return ack;
}

if (require.main === module) {
  runWorkflowIntakeSmoke().catch((err) => {
    console.error(`[workflow-intake-smoke] ${err?.message || String(err)}`);
    process.exit(1);
  });
}

module.exports = { runWorkflowIntakeSmoke };
