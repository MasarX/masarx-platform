const fs = require('fs');
const path = require('path');
const vm = require('vm');
const ts = require('typescript');
const { webcrypto } = require('crypto');

describe('tenant admin lifecycle edge functions', () => {
  const orgProfilePath = path.join(
    __dirname,
    '../../../supabase/functions/organization-profile/index.ts',
  );
  const userInvitePath = path.join(
    __dirname,
    '../../../supabase/functions/tenant-user-invite/index.ts',
  );
  const consoleRequestPath = path.join(
    __dirname,
    '../../../supabase/functions/tenant-signup-console-request/index.ts',
  );
  const orgProfile = fs.readFileSync(orgProfilePath, 'utf8');
  const userInvite = fs.readFileSync(userInvitePath, 'utf8');
  const consoleRequest = fs.readFileSync(consoleRequestPath, 'utf8');

  test('organization-profile is browser-safe and writes only through canonical RPCs', () => {
    expect(orgProfile).toContain('if (req.method === "OPTIONS")');
    expect(orgProfile).toContain('allowedMethods: ["POST", "OPTIONS"]');
    expect(orgProfile).toContain('"organization_profile_read_v1"');
    expect(orgProfile).toContain('"ui_update_organization_profile_v1"');
    expect(orgProfile).toContain('"register_artifact_v1"');
    expect(orgProfile).toContain('label-render-assets');
    expect(orgProfile).toContain('db: { schema: "api" }');
    expect(orgProfile).not.toContain('.from("artifacts")');
    expect(orgProfile).toContain('invalid_logo_file');
    expect(orgProfile).toContain('invalid_logo_image');
    expect(orgProfile).not.toContain('"image/svg+xml"');
  });

  // Runs the real entry point and its real shared modules; only the environment and the Supabase client are replaced.
  const ORG = '11111111-1111-4111-8111-111111111111';
  const ACTOR = '22222222-2222-4222-8222-222222222222';
  const INVITEE = '33333333-3333-4333-8333-333333333333';
  const CREATED_VERSION = '2026-12-01T00:00:00.123456Z';
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  function loadFunction(entry, { rpc = {}, auth = {}, env = {} } = {}) {
    const functionsRoot = path.join(__dirname, '../../../supabase/functions');
    const environment = {
      EDGE_SUPABASE_URL: 'https://db.example.test', EDGE_SUPABASE_ANON_KEY: 'synthetic-anon',
      EDGE_SUPABASE_SECRET_KEY: 'sb_secret_fixture', CONSOLE_V2_ORIGIN: 'https://console-v2.example.test', ...env,
    };
    const calls = [];
    const admin = Object.fromEntries(['inviteUserByEmail', 'createUser', 'updateUserById', 'listUsers', 'deleteUser'].map(name => [name,
      jest.fn(async (...args) => {
        calls.push(name);
        return auth[name] ? auth[name](...args) : { data: { user: { id: INVITEE, updated_at: CREATED_VERSION } }, error: null };
      })]));
    const answers = {
      tenant_user_invite_assert_operator_v1: { data: { organization_id: ORG, organization_name: 'Tenant', actor_user_id: ACTOR } },
      tenant_user_invite_reserve_v1: { data: { ok: true, status: 'reserved', reservation_id: 'seat' } },
      tenant_user_invite_seat_finalize_v1: { data: { ok: true, status: 'finalized' } },
      tenant_user_invite_rollback_v1: { data: { ok: true, status: 'released', cleanup_complete: true } },
      tenant_user_invite_resend_assert_v1: { data: { ok: true } },
      tenant_user_invite_apply_v1: args => args.p_args.preflight_only
        ? { data: { ok: true, existing_user_id: null } }
        : { data: { ok: true, user_id: args.p_args.auth_user_id, invite_redirect_to: args.p_args.invite_redirect_to } },
      ...rpc,
    };
    const rpcs = [];
    const createClient = (_url, key) => ({
      auth: { admin },
      rpc: async (name, args) => {
        calls.push(name);
        rpcs.push({ name, args, as: key === environment.EDGE_SUPABASE_SECRET_KEY ? 'service' : 'user' });
        const answer = answers[name];
        return { data: null, error: null, ...(typeof answer === 'function' ? await answer(args) : answer) };
      },
    });
    let handler;
    const sandbox = vm.createContext({
      Request, Response, Headers, URL, URLSearchParams, TextEncoder, TextDecoder, AbortController, AbortSignal,
      crypto: webcrypto, performance, setTimeout, clearTimeout, btoa, atob, fetch: async () => { throw new Error('no network'); },
      console: { log() {}, warn() {}, error() {} },
      Deno: { env: { get: name => environment[name] }, serve: fn => { handler = fn; } },
    });
    const cache = new Map();
    const load = filename => {
      if (cache.has(filename)) return cache.get(filename).exports;
      const loaded = { exports: {} };
      cache.set(filename, loaded);
      const code = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
        fileName: filename.replace(/\.mjs$/, '.ts'),
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      }).outputText;
      vm.runInContext(`(function(require,module,exports){${code}\n})`, sandbox)(specifier => {
        if (specifier.startsWith('npm:')) return { createClient };
        const local = specifier.startsWith('./_shared/')
          ? path.join(functionsRoot, specifier) : path.resolve(path.dirname(filename), specifier);
        return load(local);
      }, loaded, loaded.exports);
      return loaded.exports;
    };
    load(path.join(functionsRoot, entry, 'index.ts'));
    return {
      admin, calls, rpcs,
      send: async payload => {
        const response = await handler(new Request('https://edge.example.test/', {
          method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer synthetic.user.token' },
          body: JSON.stringify(payload),
        }));
        return { status: response.status, body: await response.json() };
      },
    };
  }
  const invitation = { email: 'new@example.test', full_name: 'New Person', role_key: 'ops_admin' };

  test('an invitation goes to the configured Console, whatever redirect the caller sends', async () => {
    const fn = loadFunction('tenant-user-invite');
    const { status, body } = await fn.send({ ...invitation, invite_redirect_to: 'https://attacker.example.test/collect' });
    expect(status).toBe(200);
    expect(fn.admin.inviteUserByEmail.mock.calls[0][1].redirectTo).toBe('https://console-v2.example.test/auth/callback');
    expect(body.result.invite_redirect_to).toBe('https://console-v2.example.test/auth/callback');
    expect(fn.calls.indexOf('tenant_user_invite_reserve_v1')).toBeLessThan(fn.calls.indexOf('tenant_user_invite_apply_v1'));
    expect(fn.calls.indexOf('tenant_user_invite_reserve_v1')).toBeLessThan(fn.calls.indexOf('inviteUserByEmail'));
    expect(fn.rpcs.find(call => call.name === 'tenant_user_invite_assert_operator_v1').as).toBe('user');
  });

  test('a password chosen before the invitation is replaced before the email, so its link stays valid', async () => {
    const fn = loadFunction('tenant-user-invite', { rpc: { tenant_user_invite_unproven_login_v1: { data: INVITEE } } });
    await fn.send(invitation);
    expect(fn.admin.updateUserById).toHaveBeenCalledWith(INVITEE, { password: expect.stringMatching(/^[0-9a-f]{64}$/) });
    // Auth cancels the emailed link when a password changes afterwards.
    expect(fn.calls.indexOf('updateUserById')).toBeLessThan(fn.calls.indexOf('inviteUserByEmail'));
    const failing = loadFunction('tenant-user-invite', {
      rpc: { tenant_user_invite_unproven_login_v1: { data: INVITEE } },
      auth: { updateUserById: () => ({ error: { message: 'down' } }) },
    });
    expect((await failing.send(invitation)).status).toBe(400);
    expect(failing.calls).not.toContain('inviteUserByEmail');
  });

  test('a new or already used login keeps its password', async () => {
    const fn = loadFunction('tenant-user-invite', { rpc: { tenant_user_invite_unproven_login_v1: { data: null } } });
    expect((await fn.send(invitation)).status).toBe(200);
    expect(fn.admin.updateUserById).not.toHaveBeenCalled();
  });

  test('no login is created when the database refuses to skip the email or the hourly limit is reached', async () => {
    for (const [code, expected] of [['invite_email_required', 403], ['rate_limited', 429]]) {
      const fn = loadFunction('tenant-user-invite', { rpc: { tenant_user_invite_reserve_v1: { data: { ok: false, code } } } });
      const { status, body } = await fn.send({ ...invitation, send_invite_email: false });
      expect([status, body.error.code]).toEqual([expected, code]);
      expect(fn.rpcs.at(-1)).toMatchObject({ as: 'service', args: { p_args: {
        actor_user_id: ACTOR, organization_id: ORG, email: 'new@example.test', send_invite_email: false,
      } } });
      expect(fn.calls).not.toContain('createUser');
      expect(fn.calls).not.toContain('inviteUserByEmail');
    }
  });

  test.each([
    ['new password login', false, false, true],
    ['emailed login', true, false, false],
    ['existing password login', false, true, false],
  ])('apply failure compensates only an owned, unsent login for %s', async (_, send, existing, remove) => {
    const fn = loadFunction('tenant-user-invite', {
      rpc: {
        tenant_user_invite_apply_v1: args => args.p_args.preflight_only
          ? { data: { ok: true } } : { error: { code: '23505' } },
      },
      auth: existing ? {
        createUser: () => ({ error: { message: 'already registered' } }),
        listUsers: () => ({ data: { users: [{ id: INVITEE, email: invitation.email }] } }),
      } : {},
    });
    expect((await fn.send({ ...invitation, send_invite_email: send })).status).toBe(400);
    expect(fn.rpcs.at(-1)).toMatchObject({ name: 'tenant_user_invite_rollback_v1', as: 'service',
      args: { p_args: { actor_user_id: ACTOR, organization_id: ORG, auth_user_id: INVITEE,
        reservation_id: 'seat', release_code: 'apply_failure' } } });
    expect(fn.admin.deleteUser).not.toHaveBeenCalled();
    expect(fn.rpcs.at(-1).args.p_args.created_auth_version).toBe(remove ? CREATED_VERSION : null);
    if (remove) expect(fn.admin.createUser).toHaveBeenCalledWith(expect.objectContaining({
      app_metadata: { invite_reservation_id: 'seat' },
    }));
  });

  test('a lost Auth creation response releases only the seat', async () => {
    const fn = loadFunction('tenant-user-invite', {
      auth: { createUser: () => { throw new Error('response lost'); } },
    });
    expect((await fn.send({ ...invitation, send_invite_email: false })).status).toBe(400);
    expect(fn.rpcs.at(-1)).toMatchObject({ name: 'tenant_user_invite_rollback_v1', args: { p_args: {
      release_code: 'auth_failure', auth_user_id: null, created_auth_version: null,
    } } });
    expect(fn.admin.deleteUser).not.toHaveBeenCalled();
  });

  test('a retry finalized while the rollback reply was delayed keeps its login', async () => {
    let released = false;
    let login = INVITEE;
    const request = { ...invitation, send_invite_email: false, idempotency_key: 'retry' };
    const fn = loadFunction('tenant-user-invite', {
      rpc: {
        tenant_user_invite_reserve_v1: () => ({ data: { ok: true, reservation_id: released ? 'retry-seat' : 'seat' } }),
        tenant_user_invite_apply_v1: ({ p_args: args }) => args.preflight_only || released
          ? { data: { ok: true, user_id: args.auth_user_id } } : { error: { code: '23505' } },
        tenant_user_invite_rollback_v1: async () => {
          released = true;
          const retried = await fn.send(request);
          expect(retried.body.result.user_id).toBe(INVITEE);
          return { data: { ok: true, status: 'released', cleanup_complete: true, ownership_attested: true } };
        },
      },
      auth: {
        createUser: () => released ? { error: { message: 'already registered' } }
          : { data: { user: { id: INVITEE, updated_at: CREATED_VERSION } } },
        listUsers: () => ({ data: { users: [{ id: login, email: invitation.email }] } }),
        deleteUser: () => { login = null; return { error: null }; },
      },
    });
    expect((await fn.send(request)).status).toBe(400);
    expect(fn.calls).toContain('tenant_user_invite_seat_finalize_v1');
    expect(login).toBe(INVITEE);
    expect(fn.admin.deleteUser).not.toHaveBeenCalled();
  });

  test.each([
    { data: { ok: false, code: 'reservation_not_active', status: 'released' } },
    { error: { code: '57014', message: 'synthetic timeout' } },
  ])('finalize failure rolls back the owned assignment and preserves emailed Auth (%j)', async answer => {
    const fn = loadFunction('tenant-user-invite', { rpc: { tenant_user_invite_seat_finalize_v1: answer } });
    const response = await fn.send({ ...invitation, actor_user_id: INVITEE, reservation_id: 'forged' });
    expect(response.status).toBe(500);
    expect(response.body).toMatchObject({ ok: false, error: { code: 'tenant_user_invite_finalize_failed' } });
    expect(fn.admin.deleteUser).not.toHaveBeenCalled();
    expect(fn.rpcs.slice(-3)).toMatchObject([
      { name: 'tenant_user_invite_apply_v1', args: { p_args: { reservation_id: 'seat', auth_user_id: INVITEE } } },
      { name: 'tenant_user_invite_seat_finalize_v1', args: { p_args: {
        reservation_id: 'seat', result: { ok: true, invite_email_sent: true, result: { user_id: INVITEE } },
      } } },
      { name: 'tenant_user_invite_rollback_v1', args: { p_args: {
        actor_user_id: ACTOR, auth_user_id: INVITEE, reservation_id: 'seat', release_code: 'finalize_failure',
      } } },
    ]);
  });

  test.each([
    [{ ok: false, code: 'seat_limit_reached' }, 409],
    [{ ok: true, status: 'reserved', idempotent: true }, 409],
    [{ ok: true, status: 'finalized' }, 400],
    [{ ok: true }, 400],
  ])('an incomplete or refused reservation fails before Auth (%j)', async (data, status) => {
    const fn = loadFunction('tenant-user-invite', { rpc: { tenant_user_invite_reserve_v1: { data } } });
    expect((await fn.send(invitation)).status).toBe(status);
    expect(fn.admin.inviteUserByEmail).not.toHaveBeenCalled();
    expect(fn.admin.createUser).not.toHaveBeenCalled();
    expect(fn.calls).not.toContain('tenant_user_invite_rollback_v1');
  });

  test('rollback failures are hard failures and do not report a normal refusal', async () => {
    for (const rollback of [
      { error: { code: '57014', message: 'synthetic rollback outage' } },
      { data: { ok: true, status: 'released' } },
      { data: { ok: true, status: 'released', ownership_attested: true } },
      () => { throw new Error('rollback reply lost'); },
      { data: { ok: false, status: 'finalized' } },
      { data: { ok: false, code: 'rollback_ownership_conflict', ownership_attested: false } },
    ]) {
      const fn = loadFunction('tenant-user-invite', {
        rpc: {
          tenant_user_invite_reserve_v1: { data: { ok: true, reservation_id: 'reservation-4' } },
          tenant_user_invite_apply_v1: args => args.p_args.preflight_only
            ? { data: { ok: true, existing_user_id: null } }
            : { error: { code: '23505', message: 'synthetic apply failure' } },
          tenant_user_invite_rollback_v1: rollback,
        },
        auth: { listUsers: () => ({ data: { users: [] }, error: null }) },
      });
      const response = await fn.send({ ...invitation, send_invite_email: false });
      expect(response.status).toBe(500);
      expect(response.body.error.code).toBe('tenant_user_invite_rollback_failed');
      expect(fn.admin.deleteUser).not.toHaveBeenCalled();
    }
  });

  test('a finalized idempotency retry returns the stored result without calling Auth or apply', async () => {
    const fn = loadFunction('tenant-user-invite', {
      rpc: {
        tenant_user_invite_reserve_v1: {
          data: {
            ok: true,
            status: 'finalized',
            idempotent: true,
            reservation_id: 'reservation-5',
            invite_email_sent: true,
            result: { ok: true, invite_email_sent: true, result: { user_id: INVITEE } },
          },
        },
      },
    });
    const response = await fn.send({ ...invitation, idempotency_key: 'retry-key' });
    expect(response.status).toBe(200);
    expect(response.body.result).toEqual({ user_id: INVITEE });
    expect(fn.admin.inviteUserByEmail).not.toHaveBeenCalled();
    expect(fn.rpcs.map(call => call.name)).toEqual([
      'tenant_user_invite_assert_operator_v1',
      'assert_organization_email_allowed_v1',
      'tenant_user_invite_reserve_v1',
    ]);
  });

  test('every refusal reads the same, so it does not reveal another organization or an existing login', async () => {
    const refusals = [
      { rpc: { tenant_user_invite_apply_v1: { error: { code: '23505', message: 'email new@example.test already belongs to another organization' } } } },
      { rpc: { tenant_user_invite_apply_v1: { error: { code: '42501', message: 'tenant_user_invite:capability_escalation' } } } },
      { auth: { inviteUserByEmail: () => ({ error: { message: 'A user with this email address has already been registered' } }) } },
    ];
    const bodies = [];
    for (const refusal of refusals) {
      const { status, body } = await loadFunction('tenant-user-invite', refusal).send(invitation);
      expect(status).toBe(400);
      bodies.push(JSON.stringify(body));
      expect(body).toMatchObject({ ok: false, error: { code: 'tenant_user_invite_unavailable' } });
      expect(body.correlation_id).toMatch(UUID);
      expect(body.request_id).toBe(body.correlation_id);
      expect(body.trace_id).toMatch(/^[0-9a-f]{32}$/i);
    }
    const stableEnvelopes = bodies.map(value => {
      const body = JSON.parse(value);
      return JSON.stringify({ ok: body.ok, error: body.error });
    });
    expect(new Set(stableEnvelopes).size).toBe(1);
    expect(bodies[0]).toContain('tenant_user_invite_unavailable');
    expect(bodies[0]).not.toMatch(/another|registered|already/i);
  });

  test('an invitation email is not sent when the Console address is not configured', async () => {
    const fn = loadFunction('tenant-user-invite', { env: { CONSOLE_V2_ORIGIN: '' } });
    const { status, body } = await fn.send({ ...invitation, invite_redirect_to: 'https://console-v2.example.test/auth/callback' });
    expect([status, body.error.code]).toEqual([503, 'invite_configuration_unavailable']);
    expect(fn.calls).toEqual([]);
  });

  test('tenant-signup-console-request creates the request as the reviewer and claims no challenge', async () => {
    const fn = loadFunction('tenant-signup-console-request', { rpc: {
      tenant_signup_request_create_reviewer_v1: { data: { ok: true, id: 'request', status: 'pending' } },
    } });
    const payload = { email: 'Owner@Example.test', full_name: 'Owner', organization_name: 'New Tenant' };
    expect((await fn.send(payload)).body).toMatchObject({ ok: true, result: { ok: true, id: 'request', status: 'pending' } });
    expect(fn.rpcs).toEqual([{ name: 'tenant_signup_request_create_reviewer_v1', as: 'user',
      args: { p_input: expect.objectContaining({ email: 'owner@example.test', organization_name: 'New Tenant' }) } }]);
    expect(consoleRequest).not.toMatch(/turnstile_verified|SERVICE_ROLE|SECRET_KEY|tenant_signup_review_apply_v1/);

    for (const [answer, status] of [
      [{ error: { code: '42501', message: 'private detail' } }, 403],
      [{ data: { ok: false, error: { code: 'rate_limited' } } }, 429],
    ]) {
      const refused = await loadFunction('tenant-signup-console-request', { rpc: {
        tenant_signup_request_create_reviewer_v1: answer } }).send(payload);
      expect(refused.status).toBe(status);
      expect(JSON.stringify(refused.body)).not.toContain('private detail');
    }
  });

  test('tenant admin functions support secret and service JWT credentials', () => {
    expect(orgProfile).toContain('const SERVICE_KEY = readEnv("EDGE_SUPABASE_SECRET_KEY", [');
    expect(orgProfile).toContain('"SUPABASE_SERVICE_ROLE_KEY"');
    expect(orgProfile).toContain('createClient(URL_BASE, SERVICE_KEY');
    for (const source of [userInvite]) {
      expect(source).toContain('const EDGE_SUPABASE_SECRET_KEY = readEnv("EDGE_SUPABASE_SECRET_KEY", [');
      expect(source).toContain('"SUPABASE_SECRET_KEY"');
      expect(source).toContain('const isJwtLike = (value: string): boolean');
      expect(source).toMatch(/const apiKeyHeader = (isJwtLike\(serviceKey\)|serviceKey)/);
      expect(source).toContain('apikey: apiKeyHeader');
    }
  });

  test('uses JWT-first credentials for tenant invites and secret-first credentials for marketplace review', () => {
    expect(userInvite).toContain(
      'const serviceKey = asString(SUPABASE_SERVICE_KEY) || asString(EDGE_SUPABASE_SECRET_KEY);',
    );
    expect(userInvite).toContain(
      '...(isJwtLike(serviceKey) ? { Authorization: `Bearer ${serviceKey}` } : {})',
    );
    expect(userInvite).toContain('const apiKeyHeader = serviceKey;');
    const marketplaceReview = fs.readFileSync(
      path.join(__dirname, '../../../supabase/functions/marketplace-participant-review/index.ts'),
      'utf8',
    );
    expect(marketplaceReview).toContain(
      'const serviceKey = asString(EDGE_SUPABASE_SECRET_KEY) || asString(SUPABASE_SERVICE_KEY);',
    );
    expect(marketplaceReview).toContain('const apiKeyHeader = isJwtLike(serviceKey)');
    expect(marketplaceReview).toContain('createClient(SUPABASE_URL, serviceKey');
  });

  test('tenant-signup-review uses the edge secret and dynamic apikey pattern', () => {
    const review = fs.readFileSync(
      path.join(__dirname, '../../../supabase/functions/tenant-signup-review/index.ts'),
      'utf8',
    );
    expect(review).toContain(
      'const serviceKey = asString(EDGE_SUPABASE_SECRET_KEY) || asString(SUPABASE_SERVICE_KEY);',
    );
    expect(review).toContain('const anonKey = asString(SUPABASE_ANON_KEY);');
    expect(review).toContain('const apiKeyHeader = isJwtLike(serviceKey)');
    expect(review).toContain('? (anonKey || serviceKey)');
    expect(review).toContain(': serviceKey;');
    expect(review).toContain('apikey: apiKeyHeader');
    expect(review).toContain('createClient(SUPABASE_URL, serviceKey');
  });
});
