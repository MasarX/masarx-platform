const { randomBytes, randomUUID } = require('node:crypto');
const { PDFDocument } = require('pdf-lib');
const { accountKeys } = require('../../../scripts/deploy/dev-journey-accounts.cjs');

class MockClient {
  connectionParameters = { query_timeout: 25000 };
  getTransactionStatus() { return 'I'; }
}
jest.mock('pg', () => ({ Client: MockClient }));
jest.unstable_mockModule('bcryptjs', () => ({ default: { compare: async (value, hash) => hash === '$2b$10$' + value } }));

let verify, proofSlot, runtime;
beforeAll(async () => {
  ({ verifyDevSlotLabel: verify } = await import('../../../scripts/deploy/dev-slot-label.mjs'));
  ({ proofSlot } = await import('../../../scripts/deploy/dev-slot-journeys.mjs'));
  runtime = await import('../../../config/ops/images/dev-runtime/profile.mjs');
});
afterEach(() => jest.restoreAllMocks());

function token(claims) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  return [encode({ alg: 'HS256' }), encode(claims), randomBytes(32).toString('base64url')].join('.');
}

async function fixture() {
  const db = new MockClient();
  const target = { environment: 'dev', synthetic: true, slotId: randomUUID(),
    release: randomBytes(20).toString('hex'), systemIdentifier: '123456789' };
  const passwords = JSON.stringify(Object.fromEntries(accountKeys.map(key => [key, randomBytes(24).toString('hex')])));
  const hosts = Object.fromEntries(['console', 'console-v2', 'kong', 'landing', 'portal'].map(k => [k, k + '.example.test']));
  const key = token({ role: 'anon', exp: 4000000000 });
  const profile = JSON.stringify({ hosts, anon_key: key });
  const manifest = { kind: 'dev-runtime', schema_version: 1, repository: runtime.REPOSITORY, ref: 'refs/heads/main',
    commit: target.release, public_config_sha256: runtime.sha256(runtime.readProfile(profile).bytes) };
  const inputs = { profile, manifest, passwords, attemptId: randomUUID() };
  const { expected } = proofSlot(db, target, inputs);
  const sender = expected.identities.find(u => u.accountKey === 'sender_user');
  const shipment = expected.shipments.find(s => s.sender_id === sender.scopeId);
  const ledger = [{ version: '1', file: 'migration.sql', digest: 'synthetic' }];
  const receipt = { slot_id: target.slotId, system_identifier: target.systemIdentifier, live: target.systemIdentifier,
    current_commit: target.release, in_progress: null, inventory: runtime.seal(ledger), migration_count: 1 };
  const capabilities = [...sender.required, 'label_design.read'];
  const state = { db, target, inputs, sender, shipment, receipt, expected, capabilities, writes: [], calls: [], ended: [],
    run: () => verify(db, target, inputs), locked: true, released: true, exact: true, revoked: true };
  let snapshot;
  db.query = async (sql, params = []) => {
    state.calls.push(sql);
    if (sql === 'BEGIN') snapshot = { digest: state.digest, draft: state.draft, session: state.session, ended: [...state.ended] };
    if (sql === 'ROLLBACK') Object.assign(state, snapshot);
    if (state.fail && sql.includes(state.fail)) throw new Error(passwords);
    if (sql.includes('pg_try_advisory')) return { rows: [{ locked: state.locked && params[0] === runtime.LOCK }] };
    if (sql.includes('pg_advisory_unlock')) return { rows: [{ released: state.released && params[0] === runtime.LOCK }] };
    if (sql.includes('pg_control_system')) return { rows: [receipt] };
    if (sql.includes('migration_ledger')) return { rows: ledger };
    if (sql.includes('schema_migrations')) return { rows: [{ version: '1' }] };
    if (sql.includes('organization_access_open_v1')) return { rows: [{ allowed: true }] };
    if (sql.includes('SELECT 1 FROM public.rbac_user_role_assignments') && state.assigned) return { rows: [{ active: true }] };
    if (sql.includes('resolve_role_keys_v1')) {
      const identity = expected.identities.find(u => u.id === params[2]);
      const grants = identity === sender ? state.capabilities : identity.required;
      return { rows: [{ roles: [identity.key], capabilities: state.drift === identity.accountKey ? ['*'] : grants }] };
    }
    if (sql.includes('FROM auth.users')) return { rows: expected.identities.map(u => ({
      id: u.id, email: u.email, raw_app_meta_data: u.metadata, valid: true, encrypted_password: '$2b$10$' + u.password,
    })) };
    if (sql.includes('FROM auth.identities')) return { rows: expected.identities.map(u => ({
      user_id: u.id, provider_id: u.id, sub: u.id, provider: 'email', email: u.email,
    })) };
    if (sql.includes('shipment_label_payload_v')) return { rows: state.samples };
    if (sql.includes('INSERT INTO masarx_dev_slot.label_session')) {
      if (state.digest) throw new Error('Conflicting receipt');
      [state.digest] = params;
      return { rows: [] };
    }
    if (sql.includes('DELETE FROM masarx_dev_slot.label_session')) {
      if (!state.digest || state.digest !== params[0]) throw new Error('Missing receipt');
      state.digest = undefined;
      return { rows: [{ digest: params[0] }] };
    }
    if (sql.includes('SELECT digest FROM masarx_dev_slot.label_session')) return { rows: state.digest ? [{ digest: state.digest }] : [] };
    if (sql.includes('SELECT r.session_id FROM auth.refresh_tokens')) {
      const match = params[2] === runtime.sha256(state.refresh);
      return { rows: match ? [{ session_id: state.issued }] : [] };
    }
    if (sql.includes('end_user_sessions_v1')) {
      if (!state.session || params[0] !== sender.id || params[1] !== state.session.id) throw new Error(passwords);
      state.ended.push(state.session.id);
      state.session = undefined;
      return { rows: [{ ended: 1 }] };
    }
    if (sql.includes('session_revoked_v1')) return { rows: [{ revoked: state.revoked && state.ended.includes(params[0]) }] };
    if (sql.includes('FROM auth.sessions')) return { rows: state.session ? [state.session] : [] };
    if (sql.includes('INSERT INTO public.label_design_drafts')) {
      const [id, organization_id, scope_type, scope_id, label_type, created_by, draft_name, draft_value] = params;
      state.draft = { id, organization_id, scope_type, scope_id, label_type, created_by, draft_name, draft_value, pristine: true };
      state.writes.push(state.draft);
      return { rows: [] };
    }
    if (sql.includes('DELETE FROM public.label_design_drafts')) {
      if (!state.draft || JSON.stringify(params) !== JSON.stringify(Object.values(state.draft).slice(0, -1))) throw new Error(passwords);
      const { id } = state.draft;
      state.draft = undefined;
      return { rows: [{ id }] };
    }
    if (sql.includes('FROM public.label_design_drafts')) return { rows: state.draft ? [state.draft] : [] };
    if (sql.includes('pg_stat_xact_user_tables')) return { rows: [{ exact: state.exact }] };
    return { rows: expected[/FROM public\.(\w+)/.exec(sql)?.[1]] ?? [] };
  };

  state.samples = [{ shipment_id: shipment.id, organization_id: sender.organizationId,
    sender_id: sender.scopeId, client_id: shipment.client_id, tracking_number: shipment.tracking_number, shipment_box_id: null }];
  state.me = { user: { id: sender.id, user_type: sender.key }, org: { id: sender.organizationId }, capabilities,
    access_scope: { scope_type: sender.scope, scope_id: sender.scopeId } };
  state.who = { ok: true, organization_id: sender.organizationId, user_id: sender.id, can_read: true, can_write: false };
  state.sample = { ok: true, payload: { ...state.samples[0] } };
  state.headers = { 'x-masarx-edge-function': 'label-renderer', 'x-masarx-renderer-transport': '1' };
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([288, 432]);
  page.drawText(inputs.attemptId);
  page.drawText(shipment.tracking_number);
  state.result = { ok: true, pdf_base64: Buffer.from(await pdf.save()).toString('base64'),
    validation: { ok: true, errors: [] }, renderer_metadata: { preview: true, renderer: 'edge/label-renderer',
      template_key: 'shipping', rendered_blocks: 2, assets_missing_count: 0, assets_missing_refs: [], assets_unknown_refs: [] } };
  state.fetch = jest.spyOn(global, 'fetch').mockImplementation(async (url, options) => {
    const path = new URL(url).pathname;
    if (path === '/auth/v1/token') {
      state.session = { id: randomUUID(), user_agent: options.headers['user-agent'] };
      state.issued = state.session.id;
      const refresh = randomBytes(24).toString('hex');
      state.refresh = refresh;
      state.jwt = token({ role: 'authenticated', sub: sender.id, session_id: state.session.id, ...state.claims });
      state.onLogin?.();
      if (state.lostLogin) throw new Error(passwords);
      if (state.loginResponse) return state.loginResponse(refresh);
      return Response.json({ access_token: state.jwt, refresh_token: refresh, user: { id: sender.id, email: sender.email, app_metadata: sender.metadata } });
    }
    if (path === '/rest/v1/rpc/ui_me_v1') return Response.json(state.me);
    if (path === '/rest/v1/rpc/label_designer_whoami') return Response.json(state.who);
    if (path === '/rest/v1/rpc/label_designer_get_sample_payload') {
      state.onSample?.();
      return Response.json(state.sample);
    }
    if (path !== '/functions/v1/label-renderer') throw new Error(passwords);
    state.onPreview?.();
    return Response.json(state.result, { headers: state.headers, status: state.status ?? 200 });
  });
  return state;
}

test('only the primary scoped sender previews the existing shipment and one owned draft', async () => {
  const s = await fixture();
  await expect(s.run()).resolves.toEqual({ authenticated: true, pdfBytes: Buffer.from(s.result.pdf_base64, 'base64').length, cleaned: true });
  const { sender, shipment, inputs } = s;
  expect(s.writes).toHaveLength(1);
  expect(s.writes[0]).toMatchObject({ id: inputs.attemptId, organization_id: sender.organizationId,
    scope_type: 'sender', scope_id: sender.scopeId, created_by: sender.id, label_type: 'shipping' });
  expect(s.fetch).toHaveBeenCalledTimes(5);
  for (const [i, [url, options]] of s.fetch.mock.calls.entries()) {
    expect(new URL(url).origin).toBe('https://kong.example.test');
    expect(options).toMatchObject({ method: 'POST', redirect: 'error', cache: 'no-store', signal: expect.any(AbortSignal) });
    expect(options.headers.apikey).toBe(JSON.parse(inputs.profile).anon_key);
    if (i) expect(options.headers.authorization).toBe('Bearer ' + s.jwt);
    else expect(JSON.parse(options.body)).toEqual({ email: sender.email, password: sender.password });
  }
  expect(JSON.parse(s.fetch.mock.calls.at(-1)[1].body)).toEqual({ mode: 'designer_preview', draft_id: inputs.attemptId,
    shipment_id: shipment.id, user_jwt: s.jwt, label_type: 'shipping' });
  expect(s.ended).toHaveLength(1);
  expect(s.draft).toBeUndefined();
  expect(s.calls.at(-1)).toContain('pg_advisory_unlock');
  expect(s.digest).toBeUndefined();
  expect(s.calls.join(' ')).not.toMatch(/GRANT |(?:INSERT INTO|DELETE FROM) (?!public.label_design_drafts|masarx_dev_slot.label_session)/);
});

test.each([
  s => { s.db.connectionParameters.query_timeout = 0; }, s => { s.db.getTransactionStatus = () => 'T'; },
  s => { s.target.synthetic = false; }, s => { s.target.environment = 'prod'; },
  s => { s.inputs.manifest.commit = 'a'.repeat(40); }, s => { s.inputs.manifest.repository = 'another'; },
  s => { s.inputs.manifest.ref = 'refs/heads/other'; }, s => { s.inputs.manifest.kind = 'other'; },
  s => { s.inputs.profile = s.inputs.profile.replace('kong.example.test', 'new.example.test'); },
  s => { s.inputs.attemptId = ''; }, s => { s.inputs.url = 'unexpected'; }, s => { s.locked = false; },
  s => { s.receipt.live = '999'; }, s => { s.receipt.inventory = 'stale'; },
  s => { s.inputs.passwords = JSON.stringify({ ...JSON.parse(s.inputs.passwords), sender_user: randomBytes(24).toString('hex') }); },
  s => { s.capabilities = s.sender.required; }, s => { s.capabilities.push('*'); },
  s => { s.samples[0].shipment_box_id = randomUUID(); }, s => { s.samples.length = 0; },
  s => { s.draft = { id: s.inputs.attemptId, scope_id: randomUUID() }; },
  s => { s.session = { id: randomUUID(), user_agent: 'dev-label/other' }; },
])('refuses stale or unsupported input before login or mutation %#', async mutate => {
  const s = await fixture();
  mutate(s);
  await expect(s.run()).rejects.toThrow(/^Synthetic DEV label proof refused at (configuration|lock|ownership)$/);
  expect(s.fetch).not.toHaveBeenCalled();
  expect(s.writes).toHaveLength(0);
  expect(s.ended).toHaveLength(0);
});

test.each([
  s => { s.claims = { session_id: randomUUID() }; }, s => { s.claims = { role: 'service_role' }; },
  s => { s.claims = { sub: randomUUID() }; }, s => { s.me.access_scope.scope_id = randomUUID(); },
  s => { s.loginResponse = refresh => Response.json({ refresh_token: refresh }); },
  s => { s.me.support_session = { id: randomUUID() }; }, s => { s.me.capabilities = s.sender.required; }, s => { s.who.can_read = false; },
  s => { s.who.can_write = true; }, s => { s.sample.payload.shipment_id = randomUUID(); },
])('rejects invalid login or sender before writing and revokes the session %#', async mutate => {
  const s = await fixture();
  mutate(s);
  await expect(s.run()).rejects.toThrow(/at (authentication|sender)$/);
  expect(s.writes).toHaveLength(0);
  expect(s.ended).toEqual([s.issued]);
  expect(s.digest).toBeUndefined();
});

test.each([
  s => { s.status = 307; }, s => { s.status = 403; }, s => { s.result.ok = false; }, s => { s.headers = {}; },
  s => { s.headers['x-masarx-renderer-transport'] = '0'; }, s => { s.result.validation.ok = false; },
  s => { s.result.renderer_metadata.preview = false; }, s => { s.result.renderer_metadata.rendered_blocks = 0; },
  s => { s.result.pdf_base64 = Buffer.from('%PDF-1.7').toString('base64'); },
  s => { s.result.pdf_base64 = Buffer.from('%PDF-1.7\nstartxref\n1\n%%EOF').toString('base64'); },
  s => { s.inputs.attemptId = randomUUID(); },
])('rejects a bad preview and still revokes and deletes exactly once %#', async mutate => {
  const s = await fixture();
  mutate(s);
  await expect(s.run()).rejects.toThrow(/at preview$/);
  expect(s.ended).toHaveLength(1);
  expect(s.draft).toBeUndefined();
  expect(s.writes).toHaveLength(1);
});

test('interrupted cleanup resumes only with the original inputs', async () => {
  const s = await fixture();
  s.fail = 'DELETE FROM public.label_design_drafts';
  await expect(s.run()).rejects.toThrow(/^Synthetic DEV label proof refused at cleanup$/);
  expect(s.ended).toHaveLength(1);
  const id = s.inputs.attemptId;
  s.inputs.attemptId = randomUUID();
  s.fail = null;
  await expect(s.run()).rejects.toThrow(/at ownership$/);
  expect(s.draft.id).toBe(id);
  s.inputs.attemptId = id;
  await expect(s.run()).resolves.toMatchObject({ cleaned: true });
  expect(s.draft).toBeUndefined();
  expect(s.ended).toHaveLength(2);
});

test('changed draft refuses deletion independently of session revocation', async () => {
  const s = await fixture();
  s.onPreview = () => { s.draft.pristine = false; };
  await expect(s.run()).rejects.toThrow(/at cleanup$/);
  expect(s.ended).toHaveLength(1);
  expect(s.calls.join(' ')).not.toMatch(/DELETE FROM public.label_design_drafts/);
});

test.each([{ revoked: false }, { exact: false }, { released: false }])('cannot pass without readback %j', async override => {
  const s = Object.assign(await fixture(), override);
  await expect(s.run()).rejects.toThrow(/^Synthetic DEV label proof refused/);
});

test('a lost revocation reply does not block draft cleanup and the same attempt recovers', async () => {
  const s = await fixture();
  s.fail = 'end_user_sessions_v1';
  await expect(s.run()).rejects.toThrow(/^Synthetic DEV label proof refused at cleanup$/);
  const id = s.session.id;
  expect(s.draft).toBeUndefined();
  s.fail = null;
  await expect(s.run()).resolves.toMatchObject({ cleaned: true });
  expect(s.ended).toHaveLength(2);
  expect(s.ended[0]).toBe(id);
  expect(s.session).toBeUndefined();
});

test.each([
  ['lost reply', { lostLogin: true }],
  ['unsuccessful response', { loginResponse: () => Response.json({}, { status: 503 }) }],
  ['truncated JSON', { loginResponse: () => new Response('{') }],
  ['null reply', { loginResponse: () => Response.json(null) }],
  ['missing tokens', { loginResponse: () => Response.json({}) }],
  ['invalid tokens', { loginResponse: () => Response.json({ access_token: 'invalid', refresh_token: '' }) }],
  ['conflicting session without refresh token', { loginResponse: () => Response.json({ access_token: token({ session_id: randomUUID() }) }) }],
])('%s leaves an unproven session for reconciliation even on retry', async (_, override) => {
  const s = Object.assign(await fixture(), override);
  await expectUnprovenSession(s);
});

test.each([true, false])('a fresh replacement cannot be adopted or recovered (lostLogin=%s)', async lostLogin => {
  const s = await fixture();
  s.lostLogin = lostLogin;
  s.onLogin = () => {
    s.issued = s.session.id = randomUUID();
    s.refresh = randomBytes(24).toString('hex');
  };
  await expectUnprovenSession(s, lostLogin ? 0 : 1);
});

async function expectUnprovenSession(s, tokenLookups = 0) {
  await expect(s.run()).rejects.toThrow(/^Synthetic DEV label proof refused at cleanup$/);
  expect(s.ended).toHaveLength(0);
  expect(s.session?.id).toBe(s.issued);
  expect(s.digest).toBeUndefined();
  expect(s.fetch).toHaveBeenCalledTimes(1);
  const original = s.session;
  s.fetch.mockClear();
  const beforeRetry = s.calls.length;
  await expect(s.run()).rejects.toThrow(/at ownership$/);
  expect(s.session).toBe(original);
  expect(s.digest).toBeUndefined();
  expect(s.ended).toHaveLength(0);
  expect(s.fetch).not.toHaveBeenCalled();
  expect(s.calls.filter(sql => sql.includes('FROM auth.refresh_tokens'))).toHaveLength(tokenLookups);
  expect(s.calls.join(' ')).not.toMatch(/INSERT INTO|end_user_sessions_v1|DELETE FROM/);
  expect(s.calls.slice(beforeRetry).join(' ')).not.toMatch(/auth\.users/);
}

test('never revokes a replacement session even if its agent matches', async () => {
  const s = await fixture();
  s.onPreview = () => { s.session = { ...s.session, id: randomUUID() }; };
  await expect(s.run()).rejects.toThrow(/at cleanup$/);
  expect(s.ended).toHaveLength(0);
  expect(s.draft).toBeUndefined();
  const replacement = s.session;
  s.fetch.mockClear();
  s.calls.length = 0;
  s.onPreview = null;
  await expect(s.run()).rejects.toThrow(/at ownership$/);
  expect(s.session).toBe(replacement);
  expect(s.ended).toHaveLength(0);
  expect(s.fetch).not.toHaveBeenCalled();
  expect(s.calls.join(' ')).not.toMatch(/auth\.users|end_user_sessions_v1|DELETE FROM/);
});

test.each(['draft', 'session', 'receipt'])('stale %s fences both interrupted artifacts before credentials', async artifact => {
  const s = await fixture();
  s.onPreview = () => { s.receipt.current_commit = randomBytes(20).toString('hex'); };
  await expect(s.run()).rejects.toThrow(/at cleanup$/);
  expect(s.draft.id).toBe(s.inputs.attemptId);
  expect(s.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
  s.receipt.current_commit = s.target.release;
  if (artifact === 'draft') s.draft.pristine = false;
  if (artifact === 'session') s.session.id = randomUUID();
  if (artifact === 'receipt') s.digest = undefined;
  s.fetch.mockClear();
  s.calls.length = 0;
  await expect(s.run()).rejects.toThrow(/at ownership$/);
  expect(s.draft.id).toBe(s.inputs.attemptId);
  expect(s.session).toBeDefined();
  expect(s.ended).toHaveLength(0);
  expect(s.fetch).not.toHaveBeenCalled();
  expect(s.calls.join(' ')).not.toMatch(/auth\.users|end_user_sessions_v1|DELETE FROM/);
});

test('recovery commits revocation even if deleting the interrupted draft rolls back', async () => {
  const s = await fixture();
  s.onPreview = () => { s.receipt.current_commit = randomBytes(20).toString('hex'); };
  await expect(s.run()).rejects.toThrow(/at cleanup$/);
  const { id } = s.session;
  expect(s.draft.id).toBe(s.inputs.attemptId);
  s.onPreview = null;
  s.receipt.current_commit = s.target.release;
  s.fail = 'DELETE FROM public.label_design_drafts';
  s.fetch.mockClear();
  await expect(s.run()).rejects.toThrow(/at ownership$/);
  expect(s.draft.id).toBe(s.inputs.attemptId);
  expect(s.ended).toEqual([id]);
  expect(s.session).toBeUndefined();
  expect(s.fetch).not.toHaveBeenCalled();
  s.fail = null;
  await expect(s.run()).resolves.toMatchObject({ cleaned: true });
});

test('a stale release after sign-in fences cleanup until the original release is restored', async () => {
  const s = await fixture();
  s.onPreview = () => { s.receipt.current_commit = randomBytes(20).toString('hex'); };
  await expect(s.run()).rejects.toThrow(/at cleanup$/);
  expect(s.ended).toHaveLength(0);
  expect(s.draft.id).toBe(s.inputs.attemptId);
  s.receipt.current_commit = s.target.release;
  s.onPreview = null;
  await expect(s.run()).resolves.toMatchObject({ cleaned: true });
  expect(s.ended).toHaveLength(2);
  expect(s.draft).toBeUndefined();
});

test.each(['draft', 'session'])('interrupted %s refuses a jointly replaced profile or release before credential access', async artifact => {
  const s = await fixture();
  s.fail = artifact === 'draft' ? 'DELETE FROM public.label_design_drafts' : 'end_user_sessions_v1';
  await expect(s.run()).rejects.toThrow(/at cleanup$/);
  const id = s[artifact].id;
  s.fail = null;
  s.fetch.mockClear();
  s.calls.length = 0;
  const { profile, manifest } = s.inputs;
  const { release } = s.target;
  s.inputs.profile = profile.replace('kong.example.test', 'new.example.test');
  manifest.public_config_sha256 = runtime.sha256(runtime.readProfile(s.inputs.profile).bytes);
  await expect(s.run()).rejects.toThrow(/at ownership$/);
  s.inputs.profile = profile;
  manifest.public_config_sha256 = runtime.sha256(runtime.readProfile(profile).bytes);
  s.target.release = manifest.commit = s.receipt.current_commit = randomBytes(20).toString('hex');
  await expect(s.run()).rejects.toThrow(/at ownership$/);
  expect(s[artifact].id).toBe(id);
  expect(s.fetch).not.toHaveBeenCalled();
  expect(s.calls.join(' ')).not.toMatch(/auth\.users|end_user_sessions_v1|DELETE FROM|INSERT INTO/);
  s.target.release = manifest.commit = s.receipt.current_commit = release;
  s.inputs.profile = JSON.stringify(JSON.parse(profile), null, 2);
  await expect(s.run()).resolves.toMatchObject({ cleaned: true });
});

test.each(['dispatcher', 'finance_viewer', 'sender_user_other', 'sender_user_empty'])(
  'rejects an overprivileged %s before sign-in', async key => {
    const s = await fixture();
    s.drift = key;
    await expect(s.run()).rejects.toThrow(/at ownership$/);
    expect(s.fetch).not.toHaveBeenCalled();
    expect(s.writes).toHaveLength(0);
  },
);

test('rechecks the primary read capability immediately before provisioning', async () => {
  const s = await fixture();
  s.onSample = () => { s.capabilities = s.sender.required; };
  await expect(s.run()).rejects.toThrow(/at draft$/);
  expect(s.writes).toHaveLength(0);
  expect(s.ended).toHaveLength(1);
});

test.each([{ drift: 'sender_user_other' }, { assigned: true }])('drift during preview denies success after cleanup %j', async drift => {
  const s = await fixture();
  s.onPreview = () => Object.assign(s, drift);
  await expect(s.run()).rejects.toThrow(/at readback$/);
  expect(s.ended).toHaveLength(1);
  expect(s.draft).toBeUndefined();
  const deletion = s.calls.findIndex(sql => sql.includes('DELETE FROM public.label_design_drafts'));
  expect(deletion).toBeGreaterThan(0);
  expect(s.calls.slice(deletion).filter(sql => ['COMMIT', 'ROLLBACK'].includes(sql))).toEqual(['COMMIT', 'ROLLBACK']);
});
