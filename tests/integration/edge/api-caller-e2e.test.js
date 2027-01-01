// Plan: PLAN-202511-testing-hardening-e2e-provenance / Step: S06
// Exact deployed api-caller proof. Enabled only by the explicit Edge E2E + proof-lane contract.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { DatabaseError, Pool } = require('pg');
const { projectFailureReason } = require('../../../scripts/deploy/dev-api-caller-proof.cjs');
const journeyAccounts = require('../../../scripts/deploy/dev-journey-accounts.cjs');
const { loadEnv } = require('../../../scripts/utils/load-env');
const { createWorkflowContext, createWorkflowTemplate } = require('../helpers/tenant-utils');

loadEnv();

function isDeployedProofEnabled(env = process.env) {
  return env.RUN_EDGE_E2E === 'true'
    && String(env.API_CALLER_GUARDED_EGRESS_PROOF_LANE || '').trim().length > 0;
}

const deployedProofEnabled = isDeployedProofEnabled();
const runIfDeployedProof = deployedProofEnabled ? describe : describe.skip;
const INVOKE_JWT =
  process.env.EDGE_TASK_TOKEN ||
  process.env.API_CALLER_SHARED_SECRET ||
  process.env.API_CALLER_DB_JWT ||
  process.env.EDGE_DB_JWT ||
  '';
const RECEIPT_CONTRACT = 'masarx.deployed-api-caller-guarded-egress.v3';
const COMPONENT_AUTHORITY = 'unsigned_component_only';
const EGRESS_MODE_INPUT = 'API_CALLER_DEPLOYED_EGRESS_MODE';
const CHECKS_BY_EGRESS_MODE = {
  dev_direct: ['private_target_denial'],
  guarded_proxy: ['private_target_denial', 'controlled_public_probe'],
};

jest.setTimeout(45_000);

function required(name, { trim = true, env = process.env } = {}) {
  const value = String(env[name] || '');
  if (!value.trim()) throw new Error(`[api-caller-e2e] Missing required proof input: ${name}`);
  return trim ? value.trim() : value;
}

function checksForEgressMode(egressMode) {
  if (typeof egressMode !== 'string' || !Object.hasOwn(CHECKS_BY_EGRESS_MODE, egressMode)) {
    throw new Error(`[api-caller-e2e] Invalid proof input: ${EGRESS_MODE_INPUT} must be dev_direct or guarded_proxy`);
  }
  return CHECKS_BY_EGRESS_MODE[egressMode];
}

function loadDeployedProofLane(env = process.env) {
  const egressMode = required(EGRESS_MODE_INPUT, { trim: false, env });
  const checkIds = checksForEgressMode(egressMode);
  const lane = { egressMode, checkIds };
  if (checkIds.includes('controlled_public_probe')) {
    lane.publicProbeUrl = required('API_CALLER_GUARDED_EGRESS_PUBLIC_PROBE_URL', { env });
    lane.expectedPublicIp = required('API_CALLER_GUARDED_EGRESS_EXPECTED_PUBLIC_IP', { env });
  }
  return lane;
}

function requiredFullSha(name) {
  const value = required(name).toLowerCase();
  if (!/^[a-f0-9]{40}$/.test(value)) {
    throw new Error(`[api-caller-e2e] Invalid proof input: ${name} must be a full 40-hex SHA`);
  }
  return value;
}

function exactPrivateTargetDenialCode(message, targetUrl, configuredCode) {
  const expected = `Egress policy violation: non-public IP target blocked (${new URL(targetUrl).hostname})`;
  if (String(message || '') !== expected) {
    throw new Error('[api-caller-e2e] Private-target denial contract mismatch');
  }
  return configuredCode;
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function writeReceipt(receiptPath, receipt) {
  if (!receiptPath) return;
  const target = path.resolve(receiptPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
}

function assertRunIdentity(runId, runAttempt) {
  const valid = (value) => typeof value === 'string' && /^[1-9][0-9]*$/.test(value);
  if (!valid(runId) || !valid(runAttempt)) {
    throw new Error('[api-caller-e2e] Run identity is missing or invalid');
  }
}

function privateTargetDenialEvidence() {
  return { denial_code_matches_expected: true, queue_row_absent: true };
}

function controlledPublicProbeEvidence() {
  return { http_status: 200, job_status: 'completed', egress_ip_matches_expected: true };
}

function proofFailureReason(stage, error) {
  return projectFailureReason(error instanceof DatabaseError
    ? { stage, sqlstate: error.code, code_token: error.message }
    : { stage, code_token: error?.code });
}

async function selectProofTarget(db) {
  // Check both the login and effective role on the connection doing the lookup.
  // A role switch or a different login on an enrolled database must never opt out.
  const { rows: identities } = await db.query(`
    SELECT session_user = 'masarx_dev_proof' AS proof_login,
           current_user = 'masarx_dev_proof' AS proof_role,
           pg_catalog.to_regnamespace('masarx_dev_slot') IS NOT NULL AS enrolled`);
  const identity = identities[0];
  if (identities.length !== 1 || typeof identity?.enrolled !== 'boolean'
    || identity.proof_login !== identity.enrolled || identity.proof_role !== identity.enrolled) {
    throw new Error('[api-caller-e2e] Invalid database proof identity');
  }

  if (!identity.enrolled) {
    const { rows } = await db.query(`
      SELECT id, organization_id, clock_timestamp()::text AS started_at
        FROM public.clients WHERE status = 'active' ORDER BY created_at, id LIMIT 1`);
    if (!rows.length) throw new Error('[api-caller-e2e] No active client exists for proof scope');
    return rows[0];
  }

  const { rows: slots } = await db.query('SELECT slot_id FROM masarx_dev_slot.identity');
  const slotId = slots[0]?.slot_id;
  const slotUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  if (slots.length !== 1 || typeof slotId !== 'string' || !slotUuid.test(slotId)) {
    throw new Error('[api-caller-e2e] Invalid enrolled slot identity');
  }
  const { organizationId, clientId } = journeyAccounts.sweepFixtureKeys(slotId);
  if (!organizationId || !clientId) throw new Error('[api-caller-e2e] Missing synthetic fixture scope');
  const { rows } = await db.query(`
    SELECT id, organization_id, clock_timestamp()::text AS started_at
      FROM masarx_dev_slot.proof_target() WHERE organization_id = $1::uuid AND id = $2::uuid`,
  [organizationId, clientId]);
  if (rows.length !== 1 || rows[0].organization_id !== organizationId || rows[0].id !== clientId) {
    throw new Error('[api-caller-e2e] Invalid active synthetic fixture scope');
  }
  return rows[0];
}

async function createProofWorkflow(client, { target, proofRunId, templateIds, failure }) {
  failure.stage = 'fixture_template';
  const { templateId } = await createWorkflowTemplate(client, {
    scopeType: 'tenant', scopeId: target.organization_id,
  });
  templateIds.push(templateId);
  return createWorkflowContext(client, {
    templateId,
    context: {
      organization_id: target.organization_id,
      client_id: target.id,
      managed_by: 'integration_plugin',
      proof: RECEIPT_CONTRACT,
      proof_run_id: proofRunId,
    },
    onWorkflowStart: () => { failure.stage = 'fixture_workflow_start'; },
  });
}

function isPublishableCheck(check) {
  const plainObject = (value) => value != null && Object.getPrototypeOf(value) === Object.prototype;
  if (!plainObject(check) ||
      !Reflect.ownKeys(check).every((key) => ['id', 'status', 'failure_class', 'failure_reason', 'evidence'].includes(key)) ||
      !['private_target_denial', 'controlled_public_probe', 'exact_test_cleanup'].includes(check.id) ||
      !['passed', 'failed', 'not_run'].includes(check.status) ||
      (Object.hasOwn(check, 'failure_class') && check.failure_class !== 'cleanup_failed')) {
    return false;
  }
  if (Object.hasOwn(check, 'failure_reason')) {
    const reason = check.failure_reason;
    const projected = Object.entries(projectFailureReason(reason));
    if (check.status !== 'failed' || !plainObject(reason) || Reflect.ownKeys(reason).length !== projected.length ||
        !projected.every(([key, value]) => Object.hasOwn(reason, key) && reason[key] === value)) {
      return false;
    }
  }
  if (!Object.hasOwn(check, 'evidence')) return true;
  const { evidence } = check;
  return plainObject(evidence) && Reflect.ownKeys(evidence).every((key) => {
    const value = evidence[key];
    return ['http_status', 'job_status', 'transport_status', 'denial_code_matches_expected',
      'egress_ip_matches_expected', 'queue_row_absent', 'target_count'].includes(key) &&
      (typeof value === 'boolean' || Number.isFinite(value) || ['permanently_failed', 'completed'].includes(value));
  });
}

function buildComponentReceipt({
  candidateSha,
  activeDeploymentSha,
  runId,
  runAttempt,
  egressMode,
  checks,
  generatedAt = new Date().toISOString(),
}) {
  if (typeof candidateSha !== 'string' || !/^[a-f0-9]{40}$/.test(candidateSha) || candidateSha !== activeDeploymentSha) {
    throw new Error('[api-caller-e2e] Candidate SHA is invalid or stale for the active deployment');
  }
  assertRunIdentity(runId, runAttempt);
  const publicChecks = Array.isArray(checks) ? Array.from(checks) : null;
  if (!publicChecks?.every(isPublishableCheck)) {
    throw new Error('[api-caller-e2e] Receipt evidence is not publishable');
  }
  const expectedIds = [...checksForEgressMode(egressMode), 'exact_test_cleanup'];
  if (publicChecks.length !== expectedIds.length ||
      !expectedIds.every((id) => publicChecks.some((check) => check.id === id))) {
    throw new Error('[api-caller-e2e] Receipt checks do not match the egress mode');
  }
  const failureCount = publicChecks.filter((check) => check.status !== 'passed').length;
  const receipt = {
    schema_version: RECEIPT_CONTRACT,
    authority: COMPONENT_AUTHORITY,
    requires_external_signature: true,
    status: failureCount ? 'failed' : 'passed',
    candidate_sha: candidateSha,
    run_id: runId,
    run_attempt: runAttempt,
    egress_mode: egressMode,
    generated_at: generatedAt,
    check_count: publicChecks.length,
    failure_count: failureCount,
    checks: publicChecks,
  };
  receipt.receipt_sha256 = sha256(JSON.stringify(receipt));
  return receipt;
}

describe('API Caller deployed proof scope', () => {
  const slot = { slot_id: '00000000-0000-4000-8000-000000000001' };
  const identity = { enrolled: true, proof_login: true, proof_role: true };
  const fixture = {
    id: 'aebd9c7b-a4ef-eaa1-550b-be3ffeabeaf4',
    organization_id: 'e9f7f671-95da-d641-83e6-6006b41fc5c4',
    started_at: '2026-07-20T00:00:00Z',
  };
  const unrelated = {
    ...fixture,
    id: '00000000-0000-4000-8000-000000000002',
    organization_id: '00000000-0000-4000-8000-000000000003',
  };

  function scopeDb({
    roles = [identity], slots = [slot], clients = [unrelated, fixture],
    billing = 'active', accessOpen = true,
  } = {}) {
    return { query: jest.fn(async (sql, params) => {
      if (sql.includes('session_user')) return { rows: roles };
      if (sql.includes('masarx_dev_slot.identity')) return { rows: slots };
      if (sql.includes('ORDER BY created_at, id LIMIT 1')) return { rows: clients.slice(0, 1) };
      if (sql.includes('FROM masarx_dev_slot.proof_target()')) {
        if (billing !== 'active' || !accessOpen) return { rows: [] };
        return { rows: clients.filter(c => c.organization_id === params[0] && c.id === params[1]) };
      }
      throw new Error('Unexpected proof query');
    }) };
  }

  test('selects the exact enrolled fixture even when another client is active first', async () => {
    const db = scopeDb();
    await expect(selectProofTarget(db)).resolves.toEqual(fixture);
    expect(db.query).toHaveBeenNthCalledWith(1, expect.stringContaining("session_user = 'masarx_dev_proof'"));
    expect(db.query).toHaveBeenNthCalledWith(1, expect.stringContaining("current_user = 'masarx_dev_proof'"));
    expect(db.query).toHaveBeenNthCalledWith(2, 'SELECT slot_id FROM masarx_dev_slot.identity');
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('FROM masarx_dev_slot.proof_target() WHERE organization_id = $1::uuid AND id = $2::uuid'),
      [fixture.organization_id, fixture.id],
    );
  });

  test.each([
    { billing: 'suspended' }, { billing: 'trial' }, { billing: null }, { accessOpen: false },
  ])('rejects the exact active client when its tenant is unavailable %#', async options => {
    await expect(selectProofTarget(scopeDb(options))).rejects.toThrow('fixture scope');
  });

  test('refuses an incomplete seed binding before reading clients', async () => {
    const db = scopeDb();
    const keys = jest.spyOn(journeyAccounts, 'sweepFixtureKeys').mockReturnValueOnce({
      organizationId: fixture.organization_id,
    });
    try {
      await expect(selectProofTarget(db)).rejects.toThrow('Missing synthetic fixture scope');
      expect(keys).toHaveBeenCalledWith(slot.slot_id);
      expect(db.query).toHaveBeenCalledTimes(2);
    } finally {
      keys.mockRestore();
    }
  });

  test.each([
    { clients: [] },
    { clients: [unrelated] },
    { clients: [{ ...fixture, id: unrelated.id }] },
    { clients: [{ ...fixture, organization_id: unrelated.organization_id }] },
    { clients: [fixture, fixture] },
  ])('rejects absent or conflicting active scope %#', async options => {
    const db = scopeDb(options);
    await expect(selectProofTarget(db)).rejects.toThrow('fixture scope');
    expect(db.query).toHaveBeenCalledTimes(3);
  });

  test.each([
    { slots: [] }, { slots: [{ slot_id: null }] }, { slots: [{ slot_id: 'invalid' }] }, { slots: [slot, slot] },
  ])('rejects invalid enrollment identity %#', async options => {
    const db = scopeDb(options);
    await expect(selectProofTarget(db)).rejects.toThrow('slot identity');
    expect(db.query).toHaveBeenCalledTimes(2);
  });

  test.each([
    { roles: [] }, { roles: [{}] },
    { roles: [{ ...identity, proof_login: false }] },
    { roles: [{ ...identity, proof_role: false }] },
    { roles: [{ ...identity, enrolled: false }] },
    { roles: [{ enrolled: true, proof_login: false, proof_role: false }] },
  ])('refuses a missing or mismatched proof login or role %#', async options => {
    const db = scopeDb(options);
    await expect(selectProofTarget(db)).rejects.toThrow('proof identity');
    expect(db.query).toHaveBeenCalledTimes(1);
  });

  test('preserves first-active selection outside enrolled databases', async () => {
    const roles = [{ enrolled: false, proof_login: false, proof_role: false }];
    const db = scopeDb({ roles });
    await expect(selectProofTarget(db)).resolves.toEqual(unrelated);
    expect(db.query).toHaveBeenCalledTimes(2);
    await expect(selectProofTarget(scopeDb({ roles, clients: [] }))).rejects.toThrow('No active client');
  });
});

describe('API Caller deployed receipt component contract', () => {
  const candidateSha = '0123456789abcdef0123456789abcdef01234567';
  const receiptInputs = {
    candidateSha,
    activeDeploymentSha: candidateSha,
    runId: '123456789',
    runAttempt: '1',
    egressMode: 'guarded_proxy',
    generatedAt: '2026-07-20T00:00:00.000Z',
  };
  const privateDenial = {
    id: 'private_target_denial', status: 'passed', evidence: privateTargetDenialEvidence(),
  };
  const publicProbe = {
    id: 'controlled_public_probe', status: 'passed', evidence: controlledPublicProbeEvidence(),
  };
  const cleanup = { id: 'exact_test_cleanup', status: 'passed', evidence: { target_count: 2 } };
  const guardedChecks = [privateDenial, publicProbe, cleanup];
  const directChecks = [privateDenial, { ...cleanup, evidence: { target_count: 1 } }];
  const probeInputs = {
    API_CALLER_GUARDED_EGRESS_PUBLIC_PROBE_URL: 'https://probe.example.test/egress-ip',
    API_CALLER_GUARDED_EGRESS_EXPECTED_PUBLIC_IP: '203.0.113.1',
  };

  test('selects deployed proof only for an explicit non-empty proof lane', () => {
    expect(isDeployedProofEnabled({ RUN_EDGE_E2E: 'true' })).toBe(false);
    expect(isDeployedProofEnabled({
      RUN_EDGE_E2E: 'true',
      API_CALLER_GUARDED_EGRESS_PROOF_LANE: '   ',
    })).toBe(false);
    expect(isDeployedProofEnabled({
      RUN_EDGE_E2E: 'false',
      API_CALLER_GUARDED_EGRESS_PROOF_LANE: 'db-dev',
    })).toBe(false);
    expect(isDeployedProofEnabled({
      RUN_EDGE_E2E: 'true',
      API_CALLER_GUARDED_EGRESS_PROOF_LANE: 'db-dev',
    })).toBe(true);
  });

  test.each([undefined, '', '   '])('rejects missing deployed egress mode %#', (egressMode) => {
    expect(() => loadDeployedProofLane({ API_CALLER_DEPLOYED_EGRESS_MODE: egressMode }))
      .toThrow('Missing required proof input: API_CALLER_DEPLOYED_EGRESS_MODE');
  });

  test.each(['proxy', ' dev_direct', 'toString'])('rejects invalid deployed egress mode %#', (egressMode) => {
    expect(() => loadDeployedProofLane({ API_CALLER_DEPLOYED_EGRESS_MODE: egressMode }))
      .toThrow('API_CALLER_DEPLOYED_EGRESS_MODE must be dev_direct or guarded_proxy');
  });

  test('loads the DEV direct lane and builds its receipt without public probe inputs', () => {
    const lane = loadDeployedProofLane({ API_CALLER_DEPLOYED_EGRESS_MODE: 'dev_direct' });
    expect(lane).toEqual({ egressMode: 'dev_direct', checkIds: ['private_target_denial'] });
    const receipt = buildComponentReceipt({ ...receiptInputs, egressMode: lane.egressMode, checks: directChecks });
    expect(receipt).toMatchObject({ egress_mode: 'dev_direct', status: 'passed', check_count: 2 });
    expect(receipt.checks.map(({ id }) => id)).toEqual(['private_target_denial', 'exact_test_cleanup']);
    expect(() => buildComponentReceipt({ ...receiptInputs, egressMode: lane.egressMode, checks: guardedChecks }))
      .toThrow('Receipt checks do not match the egress mode');
  });

  test('loads both checks and the public probe inputs in the guarded proxy lane', () => {
    expect(loadDeployedProofLane({ API_CALLER_DEPLOYED_EGRESS_MODE: 'guarded_proxy', ...probeInputs })).toEqual({
      egressMode: 'guarded_proxy',
      checkIds: ['private_target_denial', 'controlled_public_probe'],
      publicProbeUrl: probeInputs.API_CALLER_GUARDED_EGRESS_PUBLIC_PROBE_URL,
      expectedPublicIp: probeInputs.API_CALLER_GUARDED_EGRESS_EXPECTED_PUBLIC_IP,
    });
  });

  test.each(Object.keys(probeInputs))('requires %s in the guarded proxy lane', (name) => {
    expect(() => loadDeployedProofLane({
      API_CALLER_DEPLOYED_EGRESS_MODE: 'guarded_proxy', ...probeInputs, [name]: '',
    })).toThrow(`Missing required proof input: ${name}`);
  });

  test('rejects missing or duplicate declared receipt checks', () => {
    for (const checks of [directChecks, [privateDenial, privateDenial, cleanup]]) {
      expect(() => buildComponentReceipt({ ...receiptInputs, checks }))
        .toThrow('Receipt checks do not match the egress mode');
    }
  });

  test.each(['not_run', 'failed'])('records a failed receipt when a declared check is %s', (status) => {
    const checks = [privateDenial, { id: publicProbe.id, status }, cleanup];
    expect(buildComponentReceipt({ ...receiptInputs, checks })).toMatchObject({
      status: 'failed', failure_count: 1,
    });
  });

  test('emits only an exact-SHA unsigned component with redacted network evidence', () => {
    const receipt = buildComponentReceipt({ ...receiptInputs, checks: guardedChecks });
    expect(receipt).toMatchObject({
      authority: 'unsigned_component_only',
      requires_external_signature: true,
      candidate_sha: candidateSha,
      status: 'passed',
    });
    const serialized = JSON.stringify(receipt);
    expect(serialized).not.toContain('probe.example.test');
    expect(serialized).not.toContain('8.8.8.8');
    expect(serialized).not.toContain('NON_PUBLIC_DESTINATION_DENIED');
  });

  test.each([
    ['', candidateSha],
    ['short', 'short'],
    [candidateSha, 'fedcba9876543210fedcba9876543210fedcba98'],
  ])('fails closed on missing, invalid, or stale candidate identity %#', (candidate, active) => {
    expect(() => buildComponentReceipt({
      candidateSha: candidate,
      activeDeploymentSha: active,
      runId: receiptInputs.runId,
      runAttempt: receiptInputs.runAttempt,
      checks: [],
    })).toThrow(/invalid or stale/);
  });

  test('binds exact run identity strings into the receipt digest', () => {
    const { receipt_sha256: digest, ...receipt } = buildComponentReceipt({ ...receiptInputs, checks: guardedChecks });
    expect(receipt.run_id).toBe(receiptInputs.runId);
    expect(receipt.run_attempt).toBe(receiptInputs.runAttempt);
    expect(digest).toBe(sha256(JSON.stringify(receipt)));
    expect(buildComponentReceipt({ ...receiptInputs, runAttempt: '2', checks: guardedChecks }).receipt_sha256)
      .not.toBe(digest);
  });

  test.each(['runId', 'runAttempt'].flatMap((field) =>
    [undefined, '', '0', '01', '1.5', '-1', 'abc', '12 ', 12].map((value) => [field, value]),
  ))('rejects invalid %s in the receipt identity %#', (field, value) => {
    expect(() => buildComponentReceipt({ ...receiptInputs, [field]: value, checks: [] }))
      .toThrow('[api-caller-e2e] Run identity is missing or invalid');
  });

  test('publishes only the v3 receipt fields and redacted deployed check evidence', () => {
    const receipt = buildComponentReceipt({ ...receiptInputs, checks: guardedChecks });
    expect(receipt.schema_version).toBe('masarx.deployed-api-caller-guarded-egress.v3');
    expect(receipt.egress_mode).toBe('guarded_proxy');
    expect(receipt.checks.map(({ id }) => id)).toEqual([
      'private_target_denial', 'controlled_public_probe', 'exact_test_cleanup',
    ]);
    expect(Object.keys(receipt)).toEqual([
      'schema_version', 'authority', 'requires_external_signature', 'status', 'candidate_sha', 'run_id',
      'run_attempt', 'egress_mode', 'generated_at', 'check_count', 'failure_count', 'checks', 'receipt_sha256',
    ]);
    const { receipt_sha256: digest, ...payload } = JSON.parse(JSON.stringify(receipt));
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    function assertNoNetworkHashes(entries) {
      for (const [key, value] of Object.entries(entries)) {
        expect(key).not.toMatch(/_sha256$/);
        if (typeof value === 'string') expect(value).not.toMatch(/^[a-f0-9]{64}$/i);
        else if (value !== null && typeof value === 'object') assertNoNetworkHashes(value);
      }
    }
    assertNoNetworkHashes(payload);
  });

  test('extracts only allowlisted diagnostics from PostgreSQL errors', () => {
    const error = new DatabaseError('synthetic private message', 0, 'error');
    error.code = 'P0001';
    error.detail = 'synthetic private detail';
    expect(proofFailureReason('fixture_workflow_start', error)).toEqual({
      stage: 'fixture_workflow_start', sqlstate: 'P0001', code_token: 'other',
    });
    expect(proofFailureReason('fixture_template', new Error('synthetic private message'))).toEqual({
      stage: 'fixture_template',
    });
  });

  test.each([
    ['workflow_run_missing', null],
    ['workflow_steps_missing', crypto.randomUUID()],
  ])('starts the new tenant fixture and publishes %s', async (codeToken, runId) => {
    const target = { id: crypto.randomUUID(), organization_id: crypto.randomUUID() };
    const proofRunId = crypto.randomUUID();
    const templateId = crypto.randomUUID();
    const templateIds = [];
    const failure = {};
    const query = jest.fn()
      .mockResolvedValueOnce({ rows: [{ id: templateId }] })
      .mockResolvedValueOnce({ rows: [{ id: crypto.randomUUID() }] })
      .mockResolvedValueOnce({ rows: [{ run_id: runId }] })
      .mockResolvedValueOnce({ rows: [] });
    const reason = await createProofWorkflow({ query }, { target, proofRunId, templateIds, failure })
      .catch(error => proofFailureReason(failure.stage, error));

    expect(query).toHaveBeenNthCalledWith(1, expect.stringContaining('INSERT INTO workflow_templates'),
      expect.arrayContaining(['active', 'tenant', target.organization_id]));
    expect(query).toHaveBeenNthCalledWith(2, expect.stringContaining('INSERT INTO workflow_template_steps'),
      expect.arrayContaining([templateId, 'workflow_control']));
    expect(query).toHaveBeenNthCalledWith(3, expect.stringContaining('SELECT start_workflow_run'),
      [templateId, expect.any(String)]);
    expect(JSON.parse(query.mock.calls[2][1][1])).toMatchObject({
      organization_id: target.organization_id, client_id: target.id, proof_run_id: proofRunId,
    });
    expect(query).toHaveBeenCalledTimes(runId ? 4 : 3);
    expect(templateIds).toEqual([templateId]);
    expect(reason).toEqual({ stage: 'fixture_workflow_start', code_token: codeToken });
  });

  test('accepts a projected failure reason on a failed check', () => {
    const failure = {
      ...publicProbe,
      status: 'failed',
      failure_reason: { stage: 'insert_error', sqlstate: '22023', code_token: 'outbound_url_invalid' },
    };
    const receipt = buildComponentReceipt({ ...receiptInputs, checks: [privateDenial, failure, cleanup] });
    expect(receipt.checks[1]).toEqual(failure);
  });

  test.each([
    ...['a'.repeat(64), 'https://probe.example.test', '203.0.113.1', 'free text', {}, [], null, Infinity]
      .map((value) => ({ evidence: { job_status: value } })),
    { unexpected: true },
    { id: 'unknown' },
    { status: 'unknown' },
    { failure_class: 'unknown' },
    { failure_reason: { stage: 'insert_error' } },
    { status: 'failed', failure_reason: { stage: 'insert_error', message: 'synthetic private text' } },
    { status: 'failed', failure_reason: { stage: 'insert_error', sqlstate: '22023', code_token: 'synthetic_private_value' } },
    { evidence: { unexpected_sha256: true } },
  ])('rejects unpublished check fields and values %#', (override) => {
    const checks = [{ id: 'controlled_public_probe', status: 'passed', ...override }];
    expect(() => buildComponentReceipt({ ...receiptInputs, checks }))
      .toThrow('[api-caller-e2e] Receipt evidence is not publishable');
  });

  test('maps only the exact live private-target denial to the configured code', () => {
    const target = 'https://127.0.0.1:1/proof';
    expect(exactPrivateTargetDenialCode(
      'Egress policy violation: non-public IP target blocked (127.0.0.1)',
      target,
      'NON_PUBLIC_DESTINATION_DENIED',
    )).toBe('NON_PUBLIC_DESTINATION_DENIED');
    expect(() => exactPrivateTargetDenialCode(
      'some free-form denial text',
      target,
      'NON_PUBLIC_DESTINATION_DENIED',
    )).toThrow(/contract mismatch/);
  });
});

async function readProofRowCounts(db, proofRunId, workflowRunIds = [], templateIds = []) {
  const { rows: [{ observed_at: observedAt, ...counts }] } = await db.query(`
    WITH proof_runs AS (
      SELECT id FROM public.workflow_runs WHERE context->>'proof_run_id' = $1
    )
    SELECT (SELECT count(*)::int FROM public.outbound_calls WHERE context->>'proof_run_id' = $1) AS jobs,
      (SELECT count(*)::int FROM proof_runs) AS runs,
      (SELECT count(*)::int FROM public.workflow_run_steps
        WHERE workflow_run_id IN (SELECT id FROM proof_runs) OR workflow_run_id = ANY($2::uuid[])) AS steps,
      (SELECT count(*)::int FROM public.workflow_templates WHERE id = ANY($3::uuid[])) AS templates,
      (SELECT count(*)::int FROM public.workflow_template_steps
        WHERE workflow_template_id = ANY($3::uuid[])) AS template_steps,
      clock_timestamp()::text AS observed_at`,
  [proofRunId, workflowRunIds, templateIds]);
  return { counts, observedAt };
}

async function verifyRetainedAudit(db, fixture, startedAt, endedAt) {
  const { jobId, runId, stepId, clientId, organizationId, resolutionId } = fixture;
  const { rows: [result] } = await db.query(`
    WITH policy AS (
      SELECT id, organization_id, resolved_at, inputs
        FROM public.settings_resolution_log
       WHERE id = $6 OR (inputs->>'target_id' = $2::uuid::text
         AND category = 'outbound_egress_policy' AND resolved_at BETWEEN $7 AND $8)
    ), decisions AS (
      SELECT id, organization_id, timestamp, decision_point
        FROM public.decision_log WHERE resource_id IN ($1, $3, $4)
    ), api_calls AS (
      SELECT id, organization_id, timestamp
        FROM public.api_call_log WHERE correlation_id = $1
    ), audited_rows AS (
      SELECT id, table_name FROM (VALUES ($1::uuid, 'outbound_calls'),
        ($3::uuid, 'workflow_runs'), ($4::uuid, 'workflow_run_steps')) AS fixture(id, table_name)
      UNION ALL SELECT id, 'settings_resolution_log' FROM policy
      UNION ALL SELECT id, 'decision_log' FROM decisions
      UNION ALL SELECT id, 'api_call_log' FROM api_calls
    )
    SELECT
      (SELECT count(*) = 2 AND count(*) FILTER (WHERE id = $6) = 1
        AND bool_and((organization_id = $5 AND resolved_at BETWEEN $7 AND $8
          AND inputs @> jsonb_build_object('target_id', $2::uuid, 'target_type', 'client',
            'call_type', 'client_webhook')) IS TRUE) FROM policy) AS policy_ok,
      (SELECT count(*) FILTER (WHERE decision_point = 'http_execution') = 1
        AND bool_and(organization_id = $5 AND timestamp BETWEEN $7 AND $8) FROM decisions) AS decisions_ok,
      (SELECT count(*) = 1 AND bool_and(organization_id = $5 AND timestamp BETWEEN $7 AND $8)
        FROM api_calls) AS api_calls_ok,
      (SELECT count(*) FILTER (WHERE audit.table_name = 'outbound_calls') > 0
        AND bool_and((audit.schema_name = 'public' AND item.id IS NOT NULL
          AND audit.created_at BETWEEN $7 AND $8
          AND (audit.table_name <> 'outbound_calls'
            OR COALESCE(audit.row_new, audit.row_old)->>'target_id' = $2::uuid::text)) IS TRUE)
        FROM public.audit_table_changes audit
        LEFT JOIN audited_rows item ON audit.pk->>'id' = item.id::text AND audit.table_name = item.table_name
       WHERE item.id IS NOT NULL OR audit.correlation_id = $1) AS row_audit_ok`,
  [jobId, clientId, runId, stepId, organizationId, resolutionId, startedAt, endedAt]);
  expect(result).toEqual({ policy_ok: true, decisions_ok: true, api_calls_ok: true, row_audit_ok: true });
}

if (!deployedProofEnabled && process.env.DATABASE_URL) {
  test('ignores untagged workflow rows added between proof snapshots', async () => {
    const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2, connectionTimeoutMillis: 8000 });
    const db = await pool.connect();
    let templateId;
    let unrelatedRunId;
    try {
      await db.query('BEGIN');
      ({ templateId } = await createWorkflowTemplate(db, { scopeType: 'global' }));
      await db.query('COMMIT');
      await db.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      const proofRunId = crypto.randomUUID();
      const { counts: before } = await readProofRowCounts(db, proofRunId);
      const { runId } = await createWorkflowContext(db, {
        templateId, context: { proof_run_id: proofRunId },
      });
      const { counts: tagged } = await readProofRowCounts(db, proofRunId);
      expect(tagged).toEqual({ jobs: 0, runs: 1, steps: 1, templates: 0, template_steps: 0 });

      const { rows } = await pool.query(
        'SELECT public.start_workflow_run($1::uuid) AS run_id', [templateId],
      );
      unrelatedRunId = rows[0].run_id;
      const { rowCount } = await db.query(
        'SELECT id FROM public.workflow_run_steps WHERE workflow_run_id = $1', [unrelatedRunId],
      );
      expect(rowCount).toBe(1);
      expect((await readProofRowCounts(db, proofRunId, [runId])).counts).toEqual(tagged);
      await db.query('DELETE FROM public.workflow_runs WHERE id = $1', [runId]);
      expect((await readProofRowCounts(db, proofRunId, [runId])).counts).toEqual(before);
    } finally {
      try {
        await db.query('ROLLBACK');
        if (unrelatedRunId) await db.query('DELETE FROM public.workflow_runs WHERE id = $1', [unrelatedRunId]);
        if (templateId) {
          await db.query('DELETE FROM public.workflow_template_steps WHERE workflow_template_id = $1', [templateId]);
          await db.query('DELETE FROM public.workflow_templates WHERE id = $1', [templateId]);
        }
      } finally {
        db.release();
        await pool.end();
      }
    }
  });
}

runIfDeployedProof('API Caller guarded egress deployed proof', () => {
  const lane = deployedProofEnabled ? loadDeployedProofLane() : null;
  const checkIds = lane?.checkIds ?? CHECKS_BY_EGRESS_MODE.guarded_proxy;
  let pool;
  let proofSetupComplete = false;
  let supabaseUrl;
  let authToken;
  let anonKey;
  let candidateSha;
  let activeDeploymentSha;
  let runId;
  let runAttempt;
  let receiptPath;
  let startedAt;
  let beforeCounts;
  let target;
  const proofRunId = crypto.randomUUID();
  const proofChecks = new Map(checkIds.map((id) => [id, { id, status: 'not_run' }]));
  const cleanupTargets = [];
  const templateIds = [];

  beforeAll(async () => {
    const databaseUrl = required('DATABASE_URL');
    supabaseUrl = required('SUPABASE_URL').replace(/\/$/, '');
    authToken = String(INVOKE_JWT || '').trim();
    if (!authToken) throw new Error('[api-caller-e2e] Missing required proof input: API caller invoke JWT');
    anonKey = String(process.env.SUPABASE_ANON_KEY || '').trim();
    candidateSha = requiredFullSha('API_CALLER_GUARDED_EGRESS_PROOF_SHA');
    activeDeploymentSha = requiredFullSha('API_CALLER_DEPLOYED_EGRESS_ACTIVE_SHA');
    if (candidateSha !== activeDeploymentSha) {
      throw new Error('[api-caller-e2e] Candidate SHA is stale for the active deployment');
    }
    runId = required('GITHUB_RUN_ID', { trim: false });
    runAttempt = required('GITHUB_RUN_ATTEMPT', { trim: false });
    assertRunIdentity(runId, runAttempt);
    receiptPath = required('API_CALLER_DEPLOYED_EGRESS_PROOF_RECEIPT_PATH');
    pool = new Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 8000, query_timeout: 25_000 });
    try {
      const db = await pool.connect();
      try {
        target = await selectProofTarget(db);
      } finally {
        db.release();
      }
      startedAt = target.started_at;
      ({ counts: beforeCounts } = await readProofRowCounts(pool, proofRunId));
      proofSetupComplete = true;
    } catch (error) {
      await pool.end();
      throw error;
    }
  });

  afterAll(async () => {
    // Preserve the primary beforeAll configuration error. No resources or valid
    // receipt identity exist until setup completes.
    if (!proofSetupComplete) return;
    let cleanupFailure;
    if (pool) {
      for (const fixture of cleanupTargets.slice().reverse()) {
        let client;
        try {
          client = await pool.connect();
          await client.query('BEGIN');
          await client.query(`DELETE FROM public.outbound_calls WHERE id = $1::uuid AND target_id = $2::uuid
            AND context->>'proof_run_id' = $3`, [fixture.jobId, target.id, proofRunId]);
          await client.query(`DELETE FROM public.workflow_runs WHERE id = $1::uuid
            AND context->>'proof_run_id' = $2`, [fixture.runId, proofRunId]);
          await client.query(`DELETE FROM public.workflow_templates WHERE id = $1::uuid
            AND scope_type = 'tenant' AND scope_id = $2::uuid`, [fixture.templateId, fixture.organizationId]);
          await client.query('COMMIT');
        } catch (error) {
          await client?.query('ROLLBACK').catch(() => {});
          cleanupFailure ??= proofFailureReason('cleanup_delete', error);
        } finally {
          client?.release();
        }
      }
      try {
        const { counts: remaining, observedAt: endedAt } = await readProofRowCounts(
          pool, proofRunId, cleanupTargets.map(fixture => fixture.runId), templateIds,
        );
        expect(remaining).toMatchObject({ jobs: 0, runs: 0, steps: 0, templates: 0, template_steps: 0 });
        expect(remaining).toEqual(beforeCounts);
        for (const fixture of cleanupTargets) {
          await verifyRetainedAudit(pool, fixture, startedAt, endedAt);
        }
      } catch (error) {
        cleanupFailure ??= proofFailureReason('cleanup_verify', error);
      } finally {
        await pool.end();
      }
    }
    const checks = Array.from(proofChecks.values());
    if (cleanupFailure) {
      checks.push({ id: 'exact_test_cleanup', status: 'failed', failure_class: 'cleanup_failed',
        failure_reason: cleanupFailure });
    } else {
      checks.push({ id: 'exact_test_cleanup', status: 'passed', evidence: { target_count: cleanupTargets.length } });
    }
    const receipt = buildComponentReceipt({
      candidateSha,
      activeDeploymentSha,
      runId,
      runAttempt,
      egressMode: lane.egressMode,
      checks,
    });
    writeReceipt(receiptPath, receipt);
    if (cleanupFailure) throw new Error('[api-caller-e2e] Exact proof cleanup or retained audit verification failed');
  });

  async function createProofJob(url, { jobId = crypto.randomUUID(), commit = true, failure }) {
    failure.stage = 'fixture_transaction';
    const client = await pool.connect();
    let transactionOpen = false;
    try {
      await client.query('BEGIN');
      transactionOpen = true;
      const workflow = await createProofWorkflow(client, { target, proofRunId, templateIds, failure });
      failure.stage = 'insert_error';
      await client.query(
        `INSERT INTO public.outbound_calls (
           id, call_type, target_type, target_id,
           method, url, headers, body,
           status, priority, retry_count, max_retries,
           scheduled_at, created_at, workflow_run_step_id,
           context, correlation_id
         ) VALUES (
           $1::uuid, 'client_webhook', 'client', $2::uuid,
           'GET', $3, '{}'::jsonb, '{}'::jsonb,
           'pending_edge', 1000, 0, 1,
           now(), now(), $4::uuid,
           $5::jsonb, $1::uuid
         )`,
        [
          jobId,
          target.id,
          url,
          workflow.stepId,
          JSON.stringify({
            organization_id: target.organization_id,
            managed_by: 'integration_plugin',
            proof: RECEIPT_CONTRACT,
             proof_run_id: proofRunId,
          }),
        ],
      );
      if (!commit) {
        failure.stage = 'fixture_rollback';
        await client.query('ROLLBACK');
        failure.stage = 'insert_accepted';
        return;
      }
      const cleanupTarget = {
        jobId, runId: workflow.runId, stepId: workflow.stepId, clientId: target.id,
        organizationId: target.organization_id, templateId: workflow.templateId,
      };
      cleanupTargets.push(cleanupTarget);
      failure.stage = 'fixture_commit';
      await client.query('COMMIT');
      transactionOpen = false;
      failure.stage = 'fixture_policy';
      const { rows: policyRows } = await client.query(
        `SELECT public.resolve_effective_outbound_egress_policy_v1($1::uuid) AS policy`,
        [jobId],
      );
      const effective = policyRows[0]?.policy || {};
      cleanupTarget.resolutionId = effective.settings_resolution_id;
      const effectiveTransport = String(effective?.managed_by || '').toLowerCase() === 'integration_plugin'
        ? 'guarded_proxy'
        : String(effective?.policy?.transport_mode || '').toLowerCase();
      if (effectiveTransport !== 'guarded_proxy') {
        throw new Error('[api-caller-e2e] Effective outbound policy did not select guarded_proxy');
      }
      return { ...cleanupTarget, effectiveTransport };
    } catch (error) {
      if (transactionOpen) await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function invokeJob(jobId) {
    return fetch(`${supabaseUrl}/functions/v1/api-caller`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${authToken}`,
        ...(anonKey ? { apikey: anonKey } : {}),
      },
      body: JSON.stringify({ job_id: jobId }),
    });
  }

  async function checkPrivateTargetDenial(failure) {
    const privateUrl = `https://127.0.0.1/${crypto.randomUUID()}`;
    const jobId = crypto.randomUUID();
    const job = createProofJob(privateUrl, { jobId, commit: false, failure }).catch((error) => {
      // Jest wraps unexpected rejections in an assertion error.
      failure.reason = proofFailureReason(failure.stage, error);
      throw error;
    });
    await expect(job).rejects.toMatchObject({ code: '22023', message: 'outbound_url_invalid' });
    expect(failure.stage).toBe('insert_error');
    failure.reason = undefined;
    failure.stage = 'queue_row_verification';
    const { rows } = await pool.query('SELECT id FROM public.outbound_calls WHERE id = $1::uuid', [jobId]);
    expect(rows).toHaveLength(0);
    return privateTargetDenialEvidence();
  }

  async function checkControlledPublicProbe(failure) {
    const { publicProbeUrl, expectedPublicIp } = lane;
    const separator = publicProbeUrl.includes('?') ? '&' : '?';
    const proofUrl = `${publicProbeUrl}${separator}proof_id=${encodeURIComponent(crypto.randomUUID())}`;
    const { jobId, effectiveTransport } = await createProofJob(proofUrl, { failure });
    expect(effectiveTransport).toBe('guarded_proxy');
    failure.stage = 'probe_response';
    const response = await invokeJob(jobId);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ job_id: jobId, success: true });
    expect(body?.result?.status).toBe(200);
    expect(body?.result?.completed).toBe(true);
    expect(body?.result?.body?.egress_ip).toBe(expectedPublicIp);

    failure.stage = 'probe_row_verification';
    const { rows } = await pool.query(
      `SELECT status, response_status_code, response_body
         FROM public.outbound_calls
        WHERE id = $1::uuid`,
      [jobId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('completed');
    expect(rows[0].response_status_code).toBe(200);
    expect(rows[0].response_body?.egress_ip).toBe(expectedPublicIp);
    return controlledPublicProbeEvidence();
  }

  const checks = {
    private_target_denial: [
      'rejects a private target at queue insertion without leaving a job', checkPrivateTargetDenial,
    ],
    controlled_public_probe: [
      'routes the controlled public probe through deployed api-caller and records the fixed egress IP',
      checkControlledPublicProbe,
    ],
  };
  for (const id of checkIds) {
    const [name, runCheck] = checks[id];
    test(name, async () => {
      const check = proofChecks.get(id);
      check.status = 'failed';
      const failure = { stage: 'other' };
      try {
        check.evidence = await runCheck(failure);
        check.status = 'passed';
      } catch (error) {
        check.failure_reason = failure.reason ?? proofFailureReason(failure.stage, error);
        throw error;
      }
    });
  }
});
