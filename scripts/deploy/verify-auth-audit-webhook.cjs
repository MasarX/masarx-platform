'use strict';

const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const CONFIG_PATH = join(__dirname, '..', '..', 'config', 'ci', 'auth-audit-webhook.json');
const REF_PATTERN = /^[a-z]{20}$/;

function loadWebhookConfig(path = CONFIG_PATH) {
  const config = JSON.parse(readFileSync(path, 'utf8'));
  if (!config || config.version !== 1 || typeof config.trigger_name !== 'string'
    || !config.source || typeof config.source.schema !== 'string'
    || typeof config.source.table !== 'string'
    || !Array.isArray(config.source.events) || config.source.events.length !== 1
    || config.source.events[0] !== 'INSERT'
    || !config.target || typeof config.target.function !== 'string'
    || typeof config.target.path !== 'string' || typeof config.target.method !== 'string'
    || !Array.isArray(config.target.required_headers)
    || config.target.required_headers.some(header => typeof header !== 'string' || !header.trim())) {
    throw new Error('Auth audit webhook contract is invalid.');
  }
  return config;
}

function quoteSqlLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function buildVerificationQuery(config = loadWebhookConfig()) {
  const source = config.source;
  return `SELECT
    t.tgname AS trigger_name,
    t.tgenabled = 'O' AS enabled,
    source_ns.nspname AS relation_schema,
    source_table.relname AS relation_table,
    pg_get_triggerdef(t.oid) AS trigger_definition,
    function_ns.nspname AS function_schema,
    function_row.proname AS function_name
  FROM pg_trigger AS t
  JOIN pg_class AS source_table ON source_table.oid = t.tgrelid
  JOIN pg_namespace AS source_ns ON source_ns.oid = source_table.relnamespace
  JOIN pg_proc AS function_row ON function_row.oid = t.tgfoid
  JOIN pg_namespace AS function_ns ON function_ns.oid = function_row.pronamespace
  WHERE NOT t.tgisinternal
    AND t.tgname = ${quoteSqlLiteral(config.trigger_name)}
    AND source_ns.nspname = ${quoteSqlLiteral(source.schema)}
    AND source_table.relname = ${quoteSqlLiteral(source.table)};`;
}

function assertWebhookRow(row, config = loadWebhookConfig()) {
  const definition = String(row?.trigger_definition || '').toLowerCase();
  const target = config.target;
  const requiredHeaders = target.required_headers.map(header => String(header).toLowerCase());
  const missing = [];
  if (row?.trigger_name !== config.trigger_name) missing.push('trigger_name');
  if (row?.enabled !== true) missing.push('enabled');
  if (row?.relation_schema !== config.source.schema) missing.push('relation_schema');
  if (row?.relation_table !== config.source.table) missing.push('relation_table');
  if (row?.function_schema !== 'supabase_functions' || row?.function_name !== 'http_request') {
    missing.push('supabase_functions.http_request');
  }
  if (!/after\s+insert\s+on\s+/i.test(definition)) missing.push('insert_event');
  if (!definition.includes(target.path.toLowerCase())) missing.push('target_path');
  if (!definition.includes(`'${target.method.toLowerCase()}'`)) missing.push('target_method');
  for (const header of requiredHeaders) {
    if (!definition.includes(header)) missing.push(`header:${header}`);
  }
  if (missing.length) {
    throw new Error(`Auth audit Database Webhook is not configured (${missing.join(',')}).`);
  }
  return true;
}

async function verifyAuthAuditWebhook({
  env = process.env,
  request = fetch,
  config = loadWebhookConfig(),
} = {}) {
  const ref = String(env.SUPABASE_PROJECT_REF || '').trim();
  const token = String(env.SUPABASE_ACCESS_TOKEN || '').trim();
  if (!REF_PATTERN.test(ref) || !token) {
    throw new Error('Auth audit Database Webhook verification requires SUPABASE_PROJECT_REF and SUPABASE_ACCESS_TOKEN.');
  }
  const response = await request(`https://api.supabase.com/v1/projects/${ref}/database/query`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ query: buildVerificationQuery(config), read_only: true }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response?.ok) throw new Error('Auth audit Database Webhook verification query failed.');
  const rows = await response.json().catch(() => null);
  if (!Array.isArray(rows) || rows.length !== 1) {
    throw new Error('Auth audit Database Webhook trigger is missing or ambiguous.');
  }
  assertWebhookRow(rows[0], config);
  console.log(`Auth audit Database Webhook verified: ${config.trigger_name}`);
  return rows[0];
}

if (require.main === module) {
  verifyAuthAuditWebhook().catch(error => {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  assertWebhookRow,
  buildVerificationQuery,
  loadWebhookConfig,
  verifyAuthAuditWebhook,
};
