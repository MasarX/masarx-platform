const { spawnSync } = require('node:child_process');
const { createHash, randomBytes, X509Certificate } = require('node:crypto');
const { existsSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { parse } = require('yaml');
const { buildSupabaseProjectUrl } = require('../../../scripts/ops/workspace/preview-project');
const { journeyAccounts, sweepFixtureKeys } = require('../../../scripts/deploy/dev-journey-accounts.cjs');

const root = resolve(__dirname, '../../..');
const workflowPath = '.github/workflows/scheduled-security-health.yml';
const scriptPath = 'scripts/deploy/dev-sweep-users.mjs';
const helperPath = 'scripts/dev/fetch-sweep-credentials.mjs';
const read = path => readFileSync(join(root, path), 'utf8');
const workflow = parse(read(workflowPath));
const job = workflow.jobs['dev-sweep-users'];
const { SWEEP_RECIPIENT_SHA256: pin, SWEEP_RECIPIENT_HOSTED_SHA256: hostedPin } = job.steps.find(step => step.run).env;
const roles = JSON.parse(read('config/dev/sweep-roles.json'));
const localCertName = 'sweep-recipient.crt';
const hostedCertName = 'sweep-recipient-hosted.crt';
const certificate = read(`config/dev/${localCertName}`);
const dispatch = {
  GITHUB_ACTIONS: 'true', DEPLOY_ENV: 'dev', GITHUB_EVENT_NAME: 'workflow_dispatch',
  GITHUB_REF: 'refs/heads/main', GITHUB_REPOSITORY: 'MasarX/masarx-platform',
};

test('sweep provisioning has one canonical DEV main dispatch job and only uploads an encrypted artifact', () => {
  expect(workflow.on.workflow_dispatch.inputs.operation.options).toContain('dev-sweep-users');
  expect(job.steps.find(step => step.run).env.DEPLOY_ENV).toBe('dev');
  expect(workflow.on.workflow_dispatch.inputs.owner_accounts).toMatchObject({ type: 'boolean', default: false });
  expect(job.steps.find(step => step.run).env.SWEEP_OWNER_ACCOUNTS).toBe('${{ inputs.owner_accounts }}');
  expect(job.environment).toBe('dev');
  expect(job.if).toBe("needs.admit.outputs.lane == 'dev-sweep-users' && needs.select-dev-target.outputs.route == format('managed:{0}', github.run_attempt) && github.repository == 'MasarX/masarx-platform'");
  expect(workflow.permissions).toEqual({ contents: 'read' });
  expect(workflow.env.NPM_CONFIG_IGNORE_SCRIPTS).toBe('true');
  const database = parse(read('.github/workflows/main.yml')).jobs.database;
  expect(job.concurrency).toEqual({ group: database.concurrency.group, 'cancel-in-progress': false });
  expect(job.steps[0].uses).toBe(database.steps.find(step => step.uses?.startsWith('actions/checkout')).uses);
  expect(job.steps[0].with['persist-credentials']).toBe(false);
  expect(job.steps[1].uses).toBe(database.steps.find(step => step.uses?.startsWith('actions/setup-node')).uses);
  expect(job.steps.filter(step => step.uses).every(step => /@[0-9a-f]{40}$/.test(step.uses))).toBe(true);
  expect(job.steps.at(-2).with).toEqual({
    name: 'dev-sweep-credentials', path: '${{ runner.temp }}/dev-sweep-credentials.cms',
    'if-no-files-found': 'error', 'retention-days': 1, 'include-hidden-files': false,
  });
  for (const path of readdirSync(join(root, '.github/workflows'))) {
    for (const [id, other] of Object.entries(parse(read(`.github/workflows/${path}`)).jobs)) {
      if (id !== 'dev-sweep-users') expect(JSON.stringify(other)).not.toMatch(/dev-sweep-users\.mjs|dev-sweep-credentials/);
    }
  }
});

test.each([
  ['stg', { DEPLOY_ENV: 'stg' }],
  ['prod', { DEPLOY_ENV: 'prod' }],
  ['unset', { DEPLOY_ENV: undefined }],
  ['push', { GITHUB_EVENT_NAME: 'push' }],
  ['branch', { GITHUB_REF: 'refs/heads/dev' }],
  ['local', { GITHUB_ACTIONS: '' }],
])('sweep provisioning rejects the %s dispatch context before configuration or credentials', (_, env) => {
  const result = spawnSync(process.execPath, [scriptPath], {
    cwd: root, env: { ...process.env, ...dispatch, ...env }, encoding: 'utf8', windowsHide: true,
  });
  expect(result.status).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr.trim()).toBe('sweep_error=dispatch_guard');
});

test('sweep delivery source contains no literal account address, hostname or credential', () => {
  const source = [...[scriptPath, helperPath, 'config/dev/sweep-roles.json'].map(read), JSON.stringify(job)].join('\n');
  expect(source).not.toMatch(/[\w.+%-]+@[\w.-]+\.[a-z]{2,}/i);
  expect(source).not.toMatch(/(?:https?:\/\/|\b)(?:[a-z0-9-]+\.)+(?:com|co|org|net|io|app|dev|invalid)\b/i);
  expect(source).not.toMatch(/['"`](?:sbp_|sb_secret_|eyJ)[\w.-]{16,}['"`]|-----BEGIN .*PRIVATE KEY-----/);
});

test('sweep role configuration only grants reviewed read, create and review-request capabilities to nonprivileged personas', () => {
  expect(Object.keys(roles)).toEqual(['finance_viewer', 'sender_user', 'dispatcher']);
  expect(roles.dispatcher).toEqual({
    scope: 'tenant',
    required: ['shipments.read', 'route_plans.read', 'routes.read', 'warehouse_transfers.read', 'console_metadata.read'],
    optional: [],
    provisionTenantRole: true,
  });
  expect(roles.finance_viewer).toEqual({
    scope: 'tenant', required: ['console_metadata.read', 'finance.read', 'cod.read', 'settlements.read'],
    optional: ['saas_billing.read'],
  });
  expect(roles.sender_user).toEqual({
    scope: 'sender', required: ['shipments.read', 'senders.read'],
    optional: [
      'recipients.read', 'addresses.read', 'labels.read', 'labels.download', 'label_design.read', 'console_metadata.read',
      'shipments.create',
      'customer_shipment_changes.request',
      'support.read', 'support.write', 'client_statements.read', 'client_invoices.read', 'pickups.request',
    ],
  });
  for (const [key, role] of Object.entries(roles)) {
    expect(key).not.toMatch(/admin|owner|service|platform/);
    expect(['tenant', 'sender']).toContain(role.scope);
    for (const capability of [...role.required, ...role.optional]) {
      expect(capability).toMatch(/^(?:[a-z_]+\.read|labels\.download|shipments\.create|customer_shipment_changes\.request|support\.write|pickups\.request)$/);
    }
  }
});

test('the signed-in sweep rule in DESIGN links to the dev procedure in DELIVERY', () => {
  const reviewSection = read('DESIGN.md').split('### Review and sweeps')[1].split('\n### ')[0];
  const delivery = read('DELIVERY.md');
  expect(reviewSection.match(/^.*DELIVERY\.md#signed-in-dev-sweep.*$/gm)).toHaveLength(1);
  // DESIGN links the procedure. Only DELIVERY names the operation.
  expect(reviewSection).not.toContain('dev-sweep-users');
  expect(delivery.split('## Environments')[1].split('\n## ')[0]).toContain('### Signed-in DEV sweep');
  expect(delivery).toContain(`](${workflowPath})`);
  expect(delivery).toContain('operation=dev-sweep-users');
});

test('sweep recipient certificate is public and matches the workflow fingerprint pin', () => {
  expect(certificate.match(/-----BEGIN CERTIFICATE-----/g)).toHaveLength(1);
  expect(certificate).not.toContain('PRIVATE KEY');
  expect(new X509Certificate(certificate).fingerprint256).toBe(pin);
});

test('hosted sweep recipient is a distinct public RSA-4096 certificate that matches its workflow pin', () => {
  const hostedCertificate = read(`config/dev/${hostedCertName}`);
  expect(hostedCertificate.match(/-----BEGIN CERTIFICATE-----/g)).toHaveLength(1);
  expect(hostedCertificate).not.toContain('PRIVATE KEY');
  const cert = new X509Certificate(hostedCertificate);
  expect(cert.publicKey.asymmetricKeyType).toBe('rsa');
  expect(cert.publicKey.asymmetricKeyDetails.modulusLength).toBe(4096);
  expect(cert.fingerprint256).toBe(hostedPin);
  expect(hostedPin).not.toBe(pin);
});

test.each([
  ['local', hostedPin, hostedPin],
  ['hosted', pin, pin],
])('sweep provisioning rejects a mismatched %s recipient pin before provisioning', (_, localPin, otherPin) => {
  const projectRef = 'a'.repeat(20);
  const result = spawnSync(process.execPath, [scriptPath], {
    cwd: root, env: {
      ...process.env, ...dispatch, SUPABASE_PROJECT_REF: projectRef,
      NEXT_PUBLIC_SUPABASE_URL: buildSupabaseProjectUrl(projectRef),
      SUPABASE_ACCESS_TOKEN: '', SUPABASE_MGMT_URL: '', RUNNER_TEMP: tmpdir(),
      SWEEP_RECIPIENT_SHA256: localPin, SWEEP_RECIPIENT_HOSTED_SHA256: otherPin,
    }, encoding: 'utf8', windowsHide: true,
  });
  expect(result.status).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr.trim()).toBe('sweep_error=recipient_fingerprint');
});

test('sweep fetch helper refuses a repository output before invoking the caller GitHub CLI', () => {
  const result = spawnSync(process.execPath, [helperPath, '--run', '1', '--key', 'unused', '--out', 'config/dev/output.json'], {
    cwd: root, env: { ...process.env, GH_CLI: 'unavailable' }, encoding: 'utf8', windowsHide: true,
  });
  expect(result.status).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr.trim()).toBe('Choose an output path outside the repository.');
  expect(existsSync(join(root, 'config/dev/output.json'))).toBe(false);
});

test('sweep fetch helper accepts a new output path outside the checkout across volumes', () => {
  const directory = mkdtempSync(join(tmpdir(), 'masarx-sweep-fetch-test-'));
  const output = join(directory, 'credentials.json');
  try {
    const result = spawnSync(process.execPath, [helperPath, '--run', '1', '--key', 'unused', '--out', output], {
      cwd: root, env: { ...process.env, GH_CLI: join(directory, 'unavailable') }, encoding: 'utf8', windowsHide: true,
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr.trim()).toBe('Could not download the encrypted sweep artifact.');
    expect(existsSync(output)).toBe(false);
  } finally {
    rmdirSync(directory);
  }
});

test('sweep provisioner masks generated passwords before use and emits fixed labels after CMS encryption', async () => {
  const { provisionSweep: runProvisionSweep } = await import('../../../scripts/deploy/dev-sweep-users.mjs');
  const directory = mkdtempSync(join(tmpdir(), 'masarx-sweep-test-'));
  const projectRef = 'a'.repeat(20);
  const projectUrl = buildSupabaseProjectUrl(projectRef);
  const token = randomBytes(24).toString('hex');
  const journeyKeys = [...Object.keys(roles), 'sender_user_other', 'sender_user_empty'];
  const journeyPasswords = JSON.stringify(Object.fromEntries(journeyKeys.map(key => [key, randomBytes(32).toString('base64url')])));
  const protectedAccounts = journeyAccounts(projectRef, journeyPasswords);
  let portalFixtureConflict = false;
  let orgId;
  let senderId;
  let shipment;
  let recipient;
  let ownerOrgId;
  let ownerSenderId;
  let ownerDriftRole;
  const ownerShipments = new Map();
  const ownerMemberships = new Map();
  const operatorCapabilities = ['organizations.read', 'shipments.read', 'shipments.write', 'console_metadata.read'];
  const shipmentWrites = jest.fn();
  const recipientWrites = jest.fn();
  const { shipmentKey: designShipmentKey } = sweepFixtureKeys(projectRef);
  const designReference = designShipmentKey.toUpperCase();
  const designRecipientKey = createHash('sha256').update(`dev-design-sweep-recipient:${designShipmentKey}`).digest('hex').slice(0, 32);
  const verifyDigits = String(100 + Number.parseInt(designRecipientKey.slice(0, 8), 16) % 100);
  const toUuid = key => key.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  const serviceKey = ['synthetic', Buffer.from(JSON.stringify({ role: 'service_role', ref: projectRef })).toString('base64url'), 'synthetic'].join('.');
  const masked = new Set();
  const labels = [];
  const users = new Map();
  const profiles = new Set();
  const passwords = [];
  const deletedRoles = [];
  const priorDispatcher = ['shipments.read', 'route_plans.read', 'routes.read', 'warehouse_transfers.read'];
  const tenantRoles = new Map([['dispatcher', priorDispatcher]]);
  let nextUserNumber = 0;
  let emailEnabled = false;
  let driftRole = null;
  const log = jest.spyOn(console, 'log').mockImplementation(line => {
    if (line.startsWith('::add-mask::')) masked.add(line.slice('::add-mask::'.length));
    else labels.push(line);
  });
  const response = payload => ({ ok: true, json: async () => payload });
  const request = jest.spyOn(global, 'fetch').mockImplementation(async (url, options) => {
    const providerPath = new URL(url).pathname;
    const body = options.body ? JSON.parse(options.body) : null;
    const authorized = options.headers.authorization.split(' ')[1];
    if (!masked.has(authorized)) throw new Error('unmasked authorization');
    if (providerPath.endsWith('/config/auth')) return response({ external_email_enabled: emailEnabled });
    if (providerPath.endsWith('/api-keys')) return response([{ name: 'service_role', api_key: serviceKey }]);
    if (providerPath.endsWith('/database/query')) {
      const { query, parameters, read_only: readOnly } = body;
      if (query.includes('FROM auth.users') && readOnly) {
        const user = users.get(parameters[0]);
        return response(user ? [{ id: user.id, role: user.role, sweep: user.app_metadata[parameters[1]] }] : []);
      }
      if (query.includes('INSERT INTO public.organizations') && !readOnly) {
        const [slug, name, orgKey, senderKey, shipmentKey, tracking, bindSender, recipientKey, phone] = parameters;
        if (bindSender) {
          expect([recipientKey, phone]).toEqual([null, null]);
          expect(slug).toMatch(/^owner-sandbox-[a-f0-9]{16}$/);
          expect(name).toMatch(/^Example Delivery [a-f0-9]{16}$/);
          expect(query).toContain('CASE WHEN $7::boolean THEN sender.id END AS sender_id');
          expect(query).toContain('AND (NOT $7::boolean OR e.sender_id = f.sender_id)');
          ownerOrgId = toUuid(orgKey);
          ownerSenderId = toUuid(senderKey);
          expect(ownerOrgId).not.toBe(orgId);
          expect(ownerSenderId).not.toBe(senderId);
          const seeded = {
            id: toUuid(shipmentKey), organizationId: ownerOrgId, senderId: ownerSenderId, tracking,
          };
          if (!ownerShipments.has(shipmentKey)) ownerShipments.set(shipmentKey, seeded);
          expect(ownerShipments.get(shipmentKey)).toEqual(seeded);
          return response([{ organization_id: ownerOrgId, sender_id: ownerSenderId, shipment_id: seeded.id }]);
        }
        orgId = toUuid(orgKey);
        senderId = toUuid(senderKey);
        expect(tracking).toMatch(/^[A-F0-9]{32}$/);
        expect(tracking).toBe(designReference);
        expect(recipientKey).toBe(designRecipientKey);
        const reservedPrefix = ['+1', '202', '555', '01'].join('');
        expect(phone.startsWith(reservedPrefix)).toBe(true);
        expect(phone).toHaveLength(reservedPrefix.length + 2);
        expect(phone.slice(reservedPrefix.length)).toMatch(/^[0-9]{2}$/);
        expect(phone.replace(/\D/g, '').slice(-3)).toBe(verifyDigits);
        expect(query).toContain('INSERT INTO public.recipients (id, organization_id, client_id, name, phone_number)');
        expect(query).toContain('JOIN recipient_fixture USING (id, organization_id, client_id, name, phone_number)');
        expect(query).toContain('AND ($8::uuid IS NULL OR e.recipient_id IS NULL OR e.recipient_id = $8::uuid)');
        expect(query).toContain('WHERE $8::uuid IS NULL OR recipient.id IS NOT NULL');
        expect(query).toContain('INSERT INTO public.shipments');
        expect(query).toContain('tracking_number, sender_id, recipient_id, service_type, status');
        expect(query).toContain('ON CONFLICT (id, client_id) DO NOTHING RETURNING id');
        expect(query).toContain('(e.organization_id, e.client_id, e.tracking_number) = (f.organization_id, f.client_id, f.tracking_number)');
        expect(query).toContain('UPDATE public.shipments sh SET recipient_id = f.recipient_id');
        expect(query).toContain('AND sh.recipient_id IS NULL AND f.recipient_id IS NOT NULL AND f.already_exists');
        const recipientId = toUuid(recipientKey);
        const expected = { id: toUuid(shipmentKey), organizationId: orgId, tracking, recipientId };
        if ((shipment?.recipientId && shipment.recipientId !== recipientId) ||
            (recipient && (recipient.id !== recipientId || recipient.phone !== phone))) {
          return response([]);
        }
        if (!recipient) {
          recipient = { id: recipientId, phone };
          recipientWrites(recipient);
        }
        if (!shipment || shipment.recipientId === null) {
          shipment = expected;
          shipmentWrites(shipment);
        }
        expect(shipment).toEqual(expected);
        return response([{ organization_id: orgId, sender_id: senderId, shipment_id: shipment.id }]);
      }
      if (query.includes('jsonb_to_recordset') && !readOnly) {
        const [organizationId, primarySenderId, expected] = parameters;
        expect([organizationId, primarySenderId]).toEqual([orgId, senderId]);
        const fixtures = JSON.parse(expected);
        expect(fixtures).toEqual(journeyKeys.filter(key => protectedAccounts[key].scopeId).map(key => {
          const { scopeId, shipment } = protectedAccounts[key];
          return {
            id: scopeId, name: `Design sweep ${key}`,
            ...(shipment && { shipment_id: shipment.tracking_number, tracking_number: shipment.tracking_number }),
          };
        }));
        expect(query).toContain('sh.sender_id IS NULL');
        expect(query).toContain('expected.shipment_id IS NULL AND NOT EXISTS');
        return response((portalFixtureConflict ? fixtures.slice(0, -1) : fixtures).map(fixture => ({
          sender_id: fixture.id, shipment_id: fixture.shipment_id ? toUuid(fixture.shipment_id).toLowerCase() : null,
        })));
      }
      if (query.includes('public.upsert_settings_value_v1') && !readOnly) {
        const [tenantId, patch, roleKey, previous] = parameters;
        const [role] = JSON.parse(patch);
        if (tenantId !== orgId || roleKey !== 'dispatcher' || role.key !== roleKey) throw new Error('incorrect tenant role patch');
        expect(JSON.parse(previous)).toEqual({ key: roleKey, capability_keys: priorDispatcher });
        expect(query).toContain('bool_and(entry = $4::jsonb)');
        expect(query).toContain('scope_type = \'tenant\' AND scoped.scope_id = $1::uuid');
        if (tenantRoles.get(roleKey) !== priorDispatcher) return response([]);
        tenantRoles.set(roleKey, role.capability_keys);
        return response([{ settings_id: orgId }]);
      }
      if (query.includes('resolve_access_control_policy_v1') && !readOnly) {
        const [scope, scopeId, id, key, useDefault] = parameters;
        if (scopeId === ownerOrgId || scopeId === ownerSenderId) {
          if (key === 'ops_admin') {
            expect([scope, scopeId, useDefault]).toEqual(['tenant', ownerOrgId, true]);
            const capabilities = key === ownerDriftRole ? [...operatorCapabilities, '*'] : operatorCapabilities;
            return response([{ roles: [key], capabilities, default_capabilities: operatorCapabilities }]);
          }
          expect([key, scope, scopeId, useDefault]).toEqual(['sender_user', 'sender', ownerSenderId, false]);
          const capabilities = [...roles.sender_user.required, ...roles.sender_user.optional];
          if (key === ownerDriftRole) capabilities.push('shipments.write');
          return response([{ roles: [key], capabilities }]);
        }
        const user = [...users.values()].find(candidate => candidate.id === id);
        const account = protectedAccounts[user.app_metadata.dev_design_sweep];
        expect([scope, scopeId, useDefault]).toEqual([roles[key].scope, account.scopeId ?? orgId, false]);
        const configured = key === 'dispatcher' ? tenantRoles.get(key) : [...roles[key].required, ...roles[key].optional];
        const capabilities = [...configured, ...(key === driftRole ? ['system.write'] : [])];
        return response([{ roles: [key], capabilities }]);
      }
      if (query.includes('INSERT INTO public.users') && !readOnly) {
        const [id, organizationId, email, name, role, scope, scopeId] = parameters;
        if (organizationId === ownerOrgId) {
          expect(users.get(email)?.app_metadata).toEqual({ dev_owner_sandbox: role });
          const membership = { id, organizationId, name, role, scope, scopeId };
          if (ownerMemberships.has(email)) expect(ownerMemberships.get(email)).toEqual(membership);
          ownerMemberships.set(email, membership);
          profiles.add(id);
          return response([{ id }]);
        }
        const accountKey = users.get(email)?.app_metadata.dev_design_sweep;
        const expectedRole = Object.hasOwn(roles, accountKey) ? accountKey : 'sender_user';
        if (organizationId !== orgId || role !== expectedRole || name !== `Design sweep ${expectedRole}` ||
            scope !== roles[role].scope || scopeId !== (protectedAccounts[accountKey]?.scopeId ?? null)) {
          throw new Error('incorrect synthetic scope');
        }
        profiles.add(id);
        return response([{ id }]);
      }
      if (query.includes('DELETE FROM public.users') && !readOnly) {
        const [id, email, organizationId, role] = parameters;
        expect(organizationId).toBe(ownerOrgId);
        expect(users.get(email)).toMatchObject({ id, app_metadata: { dev_owner_sandbox: role } });
        const membership = ownerMemberships.get(email);
        ownerMemberships.delete(email);
        profiles.delete(id);
        return response(membership ? [{ id }] : []);
      }
    }
    if (options.method === 'DELETE') {
      const id = providerPath.split('/').at(-1);
      const user = [...users.values()].find(candidate => candidate.id === id);
      if (!user || profiles.has(id)) throw new Error('cleanup must target a new auth-only account');
      deletedRoles.push(user.app_metadata.dev_design_sweep);
      users.delete(user.email);
      return { ok: true };
    }
    if (!masked.has(body?.password) || body.password.length < 24) throw new Error('unsafe simulated password');
    passwords.push(body.password);
    if (providerPath.endsWith('/admin/users') && options.method === 'POST') {
      if (!masked.has(body.email) || body.email_confirm !== true) throw new Error('unsafe simulated account');
      const user = {
        id: `30000000-0000-4000-8000-00000000000${nextUserNumber++}`,
        email: body.email, role: 'authenticated', app_metadata: body.app_metadata,
      };
      users.set(body.email, user);
      return response(user);
    }
    if (options.method === 'PUT') {
      const id = providerPath.split('/').at(-1);
      return response({ user: [...users.values()].find(user => user.id === id && profiles.has(id)) });
    }
    throw new Error('unexpected simulated request');
  });
  const recipientDirectory = mkdtempSync(join(tmpdir(), 'masarx-sweep-recipients-'));
  try {
    const recipients = [localCertName, hostedCertName].map(filename => {
      const cert = join(recipientDirectory, filename);
      const key = `${cert}.key`;
      const generated = spawnSync('openssl', [
        'req', '-new', '-x509', '-newkey', 'rsa:2048', '-noenc', '-days', '1',
        '-subj', `/CN=${filename}`, '-keyout', key, '-out', cert,
      ], { stdio: 'ignore', windowsHide: true });
      expect(generated.status).toBe(0);
      return { cert, key, pin: new X509Certificate(readFileSync(cert)).fingerprint256 };
    });
    const env = {
      ...dispatch, SUPABASE_PROJECT_REF: projectRef, NEXT_PUBLIC_SUPABASE_URL: projectUrl,
      SUPABASE_ACCESS_TOKEN: token, RUNNER_TEMP: directory,
      SWEEP_RECIPIENT_SHA256: recipients[0].pin, SWEEP_RECIPIENT_HOSTED_SHA256: recipients[1].pin,
    };
    const artifact = join(directory, 'dev-sweep-credentials.cms');
    const provisionSweep = options => runProvisionSweep(options, recipientDirectory);
    await expect(provisionSweep(env)).rejects.toBeDefined();
    expect(labels.splice(0)).toEqual(['password_sign_in=disabled']);
    expect(request).toHaveBeenCalledTimes(1);
    expect(readdirSync(directory)).toEqual([]);

    emailEnabled = true;
    driftRole = 'dispatcher';
    await expect(provisionSweep(env)).rejects.toBeDefined();
    expect(labels.splice(0)).toEqual(['password_sign_in=enabled']);
    expect(deletedRoles).toEqual(['dispatcher']);
    expect(users.size).toBe(2);
    expect(profiles.size).toBe(2);
    expect(tenantRoles.get('dispatcher')).toEqual(roles.dispatcher.required);
    expect(readdirSync(directory)).toEqual([]);
    expect(recipientWrites).toHaveBeenCalledTimes(1);
    expect(shipmentWrites).toHaveBeenCalledWith(expect.objectContaining({ recipientId: recipient.id }));

    driftRole = null;
    for (const _run of [1, 2]) {
      await provisionSweep(env);
      expect(labels.splice(0)).toEqual(['password_sign_in=enabled', 'users_ready=3', 'roles=finance_viewer,sender_user,dispatcher']);
      expect(readdirSync(directory)).toEqual(['dev-sweep-credentials.cms']);
      expect(spawnSync('openssl', ['cms', '-cmsout', '-inform', 'DER', '-in', artifact], {
        stdio: 'ignore', windowsHide: true,
      }).status).toBe(0);
      const roleKeys = Object.keys(roles);
      const runPasswords = passwords.slice(-roleKeys.length);
      const expected = Object.fromEntries(roleKeys.map((role, index) => {
        const { email } = [...users.values()].find(user => user.app_metadata.dev_design_sweep === role);
        return [role, { email, password: runPasswords[index] }];
      }));
      for (const { cert, key } of recipients) {
        const decrypted = spawnSync('openssl', [
          'cms', '-decrypt', '-binary', '-inform', 'DER', '-in', artifact,
          '-inkey', key, '-recip', cert,
        ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
        expect(decrypted.status).toBe(0);
        expect(JSON.parse(decrypted.stdout)).toEqual(expected);
      }
      rmSync(artifact);
    }
    expect(users.size).toBe(3);
    expect(profiles.size).toBe(3);
    expect(new Set(passwords).size).toBe(9);
    expect(shipmentWrites).toHaveBeenCalledTimes(1);
    expect(recipientWrites).toHaveBeenCalledTimes(1);
    expect(tenantRoles.get('dispatcher')).toContain('console_metadata.read');

    driftRole = 'finance_viewer';
    await expect(provisionSweep(env)).rejects.toBeDefined();
    expect(labels.splice(0)).toEqual(['password_sign_in=enabled']);
    expect(passwords).toHaveLength(9);
    expect(deletedRoles).toEqual(['dispatcher']);
    expect(users.size).toBe(3);
    expect(readdirSync(directory)).toEqual([]);

    expect(request.mock.calls.filter(([url, { body }]) =>
      url.endsWith('/database/query') && JSON.parse(body).query.includes('INSERT INTO public.shipments'))).toHaveLength(4);
    for (const [url, { body }] of request.mock.calls) {
      if (!url.endsWith('/database/query')) continue;
      expect(Object.keys(JSON.parse(body)).sort()).toEqual(['parameters', 'query', 'read_only']);
    }

    driftRole = null;
    expect(ownerShipments.size).toBe(0);
    expect(ownerMemberships.size).toBe(0);
    const optedIn = { ...env, SWEEP_OWNER_ACCOUNTS: 'true' };
    const sweepEmails = [...users.keys()];
    const authWrites = () => request.mock.calls.filter(([url, options]) =>
      new URL(url).pathname.includes('/auth/v1/admin/users') && ['POST', 'PUT'].includes(options.method));
    const decryptArtifact = ({ cert, key }, source, input) => spawnSync('openssl', [
      'cms', '-decrypt', '-binary', '-inform', 'DER', ...source, '-inkey', key, '-recip', cert,
    ], { input, encoding: 'utf8', stdio: [input ? 'pipe' : 'ignore', 'pipe', 'ignore'], windowsHide: true });

    // A dispatch upgrades an older sweep shipment that predates the recipient.
    shipment.recipientId = null;
    recipient = undefined;
    await provisionSweep(env);
    expect(shipmentWrites).toHaveBeenCalledTimes(2);
    expect(recipientWrites).toHaveBeenCalledTimes(2);
    expect(shipment.recipientId).toBe(recipient.id);
    rmSync(artifact);

    const matchingShipment = shipment;
    const matchingRecipient = recipient;
    const beforeRecipientConflict = authWrites().length;
    for (const [existingShipment, existingRecipient] of [
      [{ ...matchingShipment, recipientId: senderId }, matchingRecipient],
      [matchingShipment, { ...matchingRecipient, phone: matchingRecipient.phone.slice(0, -1) + ((Number(verifyDigits.at(-1)) + 1) % 10) }],
    ]) {
      shipment = existingShipment;
      recipient = existingRecipient;
      const reason = await provisionSweep(env).then(() => null, error => Object.getOwnPropertySymbols(error).map(key => error[key]));
      expect(reason).toEqual(['fixture_conflict']);
      expect(shipment).toBe(existingShipment);
      expect(recipient).toBe(existingRecipient);
    }
    expect(shipmentWrites).toHaveBeenCalledTimes(2);
    expect(recipientWrites).toHaveBeenCalledTimes(2);
    expect(authWrites()).toHaveLength(beforeRecipientConflict);
    expect(readdirSync(directory)).toEqual([]);
    shipment = matchingShipment;
    recipient = matchingRecipient;

    // A rejected owner sender policy discards both new identities before any credentials are published.
    ownerDriftRole = 'sender_user';
    const beforeRefusal = authWrites().length;
    await expect(provisionSweep(optedIn)).rejects.toBeDefined();
    expect(authWrites().slice(beforeRefusal).map(([, { method }]) => method)).toEqual(['POST', 'POST']);
    expect([...users.keys()]).toEqual(sweepEmails);
    expect(ownerMemberships.size).toBe(0);
    expect(readdirSync(directory)).toEqual([]);

    ownerDriftRole = null;
    for (const createOwner of [true, false]) {
      const begin = authWrites().length;
      await provisionSweep(optedIn);
      const writes = authWrites().slice(begin);
      const [local, hosted] = recipients.map(recipient => {
        const result = decryptArtifact(recipient, ['-in', artifact]);
        expect(result.status).toBe(0);
        return JSON.parse(result.stdout);
      });
      expect(local).toEqual(hosted);
      const sweepWrites = writes.filter(([, { method }]) => method === 'PUT');
      expect(sweepWrites).toHaveLength(3);
      expect(Object.keys(hosted).filter(key => key !== 'owner_accounts_cms')).toEqual(Object.keys(roles));
      for (const [index, key] of Object.keys(roles).entries()) {
        expect(hosted[key]).toEqual({ email: sweepEmails[index], password: JSON.parse(sweepWrites[index][1].body).password });
      }
      expect(ownerShipments.size).toBe(3);
      expect(ownerMemberships.size).toBe(2);
      expect(users.size).toBe(5);

      if (createOwner) {
        const newAccounts = writes.slice(0, -3).map(([, { method, body }]) => {
          expect(method).toBe('POST');
          return JSON.parse(body);
        });
        expect(newAccounts).toHaveLength(2);
        const sealed = Buffer.from(local.owner_accounts_cms, 'base64');
        const decrypted = decryptArtifact(recipients[0], [], sealed);
        expect(decrypted.status).toBe(0);
        expect(decryptArtifact(recipients[1], [], sealed).status).not.toBe(0);
        const owner = JSON.parse(decrypted.stdout);
        expect(Object.keys(owner)).toEqual(['operator', 'sender']);
        for (const [index, { role, scope, scopeId, name }] of [
          { role: 'ops_admin', scope: 'tenant', scopeId: null, name: 'Example Operator' },
          { role: 'sender_user', scope: 'sender', scopeId: ownerSenderId, name: 'Example Sender' },
        ].entries()) {
          const { email, password, app_metadata } = newAccounts[index];
          expect(email).toMatch(/^[a-z]+-[a-f0-9]{16}@example[.]test$/);
          expect(password).toHaveLength(24);
          expect(masked.has(email) && masked.has(password)).toBe(true);
          expect(app_metadata).toEqual({ dev_owner_sandbox: role });
          expect(ownerMemberships.get(email)).toMatchObject({ organizationId: ownerOrgId, role, scope, scopeId, name });
          expect(Object.values(owner)[index]).toEqual({ email, password });
          expect(JSON.stringify(hosted)).not.toContain(email);
          expect(JSON.stringify(hosted)).not.toContain(password);
        }
      } else {
        expect(writes).toHaveLength(3);
        expect(hosted).not.toHaveProperty('owner_accounts_cms');
      }
      rmSync(artifact);
    }

    const protectedDispatch = { ...optedIn, DEV_SWEEP_JOURNEY_PASSWORDS: journeyPasswords };
    portalFixtureConflict = true;
    const beforeConflict = authWrites().length;
    await expect(provisionSweep(protectedDispatch)).rejects.toBeDefined();
    expect(authWrites()).toHaveLength(beforeConflict);
    expect(readdirSync(directory)).toEqual([]);

    portalFixtureConflict = false;
    for (const firstRun of [true, false]) {
      const begin = authWrites().length;
      await provisionSweep(protectedDispatch);
      const writes = authWrites().slice(begin);
      expect(writes).toHaveLength(journeyKeys.length);
      for (const [index, key] of journeyKeys.entries()) {
        const { email, password } = protectedAccounts[key];
        const [url, { method, body }] = writes[index];
        if (firstRun && !Object.hasOwn(roles, key)) {
          expect(method).toBe('POST');
          expect(JSON.parse(body)).toEqual({ email, password, email_confirm: true, app_metadata: { dev_design_sweep: key } });
        } else {
          expect(method).toBe('PUT');
          const segments = new URL(url).pathname.split('/');
          expect(segments.slice(-3)).toEqual(['admin', 'users', users.get(email).id]);
          expect(JSON.parse(body)).toEqual({ password });
        }
        expect(profiles.has(users.get(email).id)).toBe(true);
      }
      for (const recipient of recipients) {
        const result = decryptArtifact(recipient, ['-in', artifact]);
        expect(result.status).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual(protectedAccounts);
      }
      expect(ownerMemberships.size).toBe(2);
      expect(ownerShipments.size).toBe(3);
      rmSync(artifact);
    }
  } finally {
    request.mockRestore();
    log.mockRestore();
    rmSync(directory, { recursive: true, force: true });
    rmSync(recipientDirectory, { recursive: true, force: true });
  }
});
