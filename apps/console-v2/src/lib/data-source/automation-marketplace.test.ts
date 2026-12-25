// The exact payload of every marketplace write, and what happens when the server refuses or cannot be read back.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const live = vi.hoisted(() => ({
  results: {} as Record<string, unknown>,
  rows: {} as Record<string, unknown>,
  error: null as { message: string } | null,
  calls: [] as Array<[string, Record<string, unknown>]>,
  invoke: vi.fn(),
}));

vi.mock('../supabase', async (original) => ({
  ...(await original<typeof import('../supabase')>()),
  getSupabaseClient: () => ({
    rpc: async (name: string, args: Record<string, unknown>) => {
      if (name === 'ui_get_resource_v1')
        return { data: live.rows[String(args.p_resource)] ?? null, error: null };
      live.calls.push([name, args]);
      return live.error ? { data: null, error: live.error } : { data: live.results[name], error: null };
    },
    functions: { invoke: live.invoke },
  }),
}));

import * as marketplace from './automation-marketplace';

const reasonOf = (promise: Promise<unknown>) =>
  promise.then(
    () => 'no error',
    (error: unknown) => marketplace.marketplaceError(error).reason,
  );

beforeEach(() => {
  Object.assign(live, { results: {}, rows: {}, error: null, calls: [] });
  live.invoke.mockReset();
});
afterEach(() => vi.restoreAllMocks());

describe('writes', () => {
  it('saves a new version of a listing as a draft', async () => {
    live.results.automation_asset_create_listing_v1 = {
      ok: true,
      listing_id: 'l1',
      listing_version_id: 'v1',
    };
    live.rows.automation_asset_listing_versions = { id: 'v1', listing_id: 'l1', publication_status: 'draft' };
    await marketplace.saveListingVersion({
      listingId: 'l1',
      kind: 'workflow_template',
      sourceId: 's1',
      title: 'Alert',
      summary: '',
      visibility: 'private',
      manifest: { display: {} },
      docs: {},
    });
    expect(live.calls).toEqual([
      [
        'automation_asset_create_listing_v1',
        {
          p_listing_id: 'l1',
          p_asset_kind: 'workflow_template',
          p_source_id: 's1',
          p_title: 'Alert',
          p_summary: null,
          p_visibility: 'private',
          p_manifest: { display: {} },
          p_docs: {},
          p_metadata: {},
          p_notes: null,
        },
      ],
    ]);
  });

  it('publishes inside the company and sends a public version for review', async () => {
    live.results.automation_asset_publish_version_v1 = { ok: true, listing_version_id: 'v1' };
    live.results.automation_asset_submit_review_v1 = { ok: true, listing_version_id: 'v1', review_id: 'r1' };
    live.rows.automation_asset_listing_versions = {
      id: 'v1',
      publication_status: 'approved',
      visibility: 'tenant_shared',
    };
    live.rows.automation_asset_reviews = { id: 'r1', listing_version_id: 'v1', review_status: 'pending' };
    expect(
      await marketplace.releaseListingVersion({ versionId: 'v1', visibility: 'tenant_shared', notes: '' }),
    ).toBe('approved');
    expect(
      await marketplace.releaseListingVersion({
        versionId: 'v1',
        visibility: 'marketplace_public',
        notes: 'First',
      }),
    ).toBe('submitted');
    expect(live.calls).toEqual([
      ['automation_asset_publish_version_v1', { p_listing_version_id: 'v1', p_visibility: 'tenant_shared' }],
      ['automation_asset_submit_review_v1', { p_listing_version_id: 'v1', p_submission_notes: 'First' }],
    ]);
  });

  it('decides a review', async () => {
    live.results.automation_asset_review_decide_v1 = { ok: true, review_id: 'r1' };
    live.rows.automation_asset_reviews = { id: 'r1', review_status: 'rejected' };
    await marketplace.decideReview({ reviewId: 'r1', decision: 'rejected', notes: 'Too broad' });
    expect(live.calls).toEqual([
      [
        'automation_asset_review_decide_v1',
        { p_review_id: 'r1', p_decision: 'rejected', p_decision_notes: 'Too broad' },
      ],
    ]);
  });

  it('installs with values and connections, and trusts only a confirmed activation', async () => {
    const input = {
      versionId: 'v1',
      scopeType: 'client' as const,
      scopeId: 'c1',
      values: { delay: '5' },
      connections: { store: 'n1' },
      activate: true,
    };
    live.rows.automation_asset_installs = {
      id: 'i1',
      install_status: 'installed',
      installed_from_listing_version_id: 'v1',
      target_scope_type: 'client',
      target_scope_id: 'c1',
    };
    live.results.automation_asset_install_v1 = {
      ok: true,
      install_id: 'i1',
      activation_result: { activated: true },
    };
    expect(await marketplace.installListing(input)).toBe('i1');
    expect(live.calls).toEqual([
      [
        'automation_asset_install_v1',
        {
          p_listing_version_id: 'v1',
          p_target_scope_type: 'client',
          p_target_scope_id: 'c1',
          p_variable_values: { delay: '5' },
          p_connection_bindings: { store: { connection_id: 'n1' } },
          p_activate: true,
        },
      ],
    ]);
    live.results.automation_asset_install_v1 = {
      ok: true,
      install_id: 'i1',
      activation_result: { activated: false },
    };
    expect(await reasonOf(marketplace.installListing(input))).toBe('unconfirmed');
  });

  it('previews, applies and forks', async () => {
    live.results.automation_asset_upgrade_preview_v1 = {
      ok: true,
      install_id: 'i1',
      current_listing_version_id: 'v1',
      target_listing_version_id: 'v2',
      has_changes: true,
      forked: false,
    };
    live.results.automation_asset_upgrade_apply_v1 = {
      ok: true,
      install_id: 'i1',
      staged_plugin_version_id: 'p2',
      runtime_activated: false,
    };
    live.results.automation_asset_fork_v1 = { ok: true, install_id: 'i1' };
    live.rows.automation_asset_installs = {
      id: 'i1',
      install_status: 'installed',
      current_listing_version_id: 'v2',
    };
    expect(await marketplace.previewUpgrade('i1')).toEqual({
      fromVersionId: 'v1',
      toVersionId: 'v2',
      hasChanges: true,
      forked: false,
    });
    expect(await marketplace.applyUpgrade({ installId: 'i1', versionId: 'v2' })).toBe('staged');
    live.rows.automation_asset_installs = {
      id: 'i1',
      install_status: 'forked',
      forked_at: '2026-10-01T00:00:00Z',
    };
    await marketplace.forkInstall({ installId: 'i1', reason: '' });
    expect(live.calls).toEqual([
      ['automation_asset_upgrade_preview_v1', { p_install_id: 'i1', p_target_listing_version_id: null }],
      ['automation_asset_upgrade_apply_v1', { p_install_id: 'i1', p_target_listing_version_id: 'v2' }],
      ['automation_asset_fork_v1', { p_install_id: 'i1', p_reason: null }],
    ]);
  });

  it('creates, replaces and revokes a connection without asking the server for a secret', async () => {
    const secret = { secret: crypto.randomUUID() };
    live.results.integration_connection_upsert_v1 = { ok: true, connection_id: 'n1', status: 'ready' };
    live.results.integration_connection_rotate_v1 = { ok: true, connection_id: 'n1' };
    live.results.integration_connection_revoke_v1 = { ok: true, connection_id: 'n1' };
    live.rows.integration_connections = {
      id: 'n1',
      status: 'ready',
      owner_scope_id: 't1',
      name: 'Store',
      credential_generation: 1,
    };
    await marketplace.createConnection({
      scopeType: 'tenant',
      scopeId: 't1',
      providerId: null,
      providerKey: 'store',
      name: 'Store',
      authType: 'api_key',
      secret,
      expiresAt: null,
    });
    // The row still shows the old secret's generation, so the replacement is not reported as done.
    expect(
      await reasonOf(marketplace.rotateConnection({ connectionId: 'n1', secret, expiresAt: null })),
    ).toBe('unconfirmed');
    live.rows.integration_connections = { id: 'n1', status: 'revoked', revoked_at: '2026-10-01T00:00:00Z' };
    await marketplace.revokeConnection({ connectionId: 'n1', reason: 'Unused' });
    expect(live.calls).toEqual([
      [
        'integration_connection_upsert_v1',
        {
          p_connection_id: null,
          p_owner_scope_type: 'tenant',
          p_owner_scope_id: 't1',
          p_provider_id: null,
          p_provider_key: 'store',
          p_name: 'Store',
          p_auth_type: 'api_key',
          p_config: null,
          p_oauth_metadata: null,
          p_metadata: null,
          p_secret_payload: secret,
          p_secret_storage_mode: 'vault',
          p_generate_secret: false,
          p_expires_at: null,
        },
      ],
      [
        'integration_connection_rotate_v1',
        { p_connection_id: 'n1', p_secret_payload: secret, p_generate_secret: false, p_expires_at: null },
      ],
      ['integration_connection_revoke_v1', { p_connection_id: 'n1', p_notes: 'Unused' }],
    ]);
  });

  it('reports a check that finds no secret', async () => {
    live.results.integration_connection_test_v1 = { ok: false, connection_id: 'n1', status: 'test_failed' };
    expect(await marketplace.checkConnection('n1')).toBe(false);
    live.results.integration_connection_test_v1 = { ok: true, connection_id: 'n1', status: 'ready' };
    live.rows.integration_connections = {
      id: 'n1',
      status: 'ready',
      credential_generation: 2,
      last_tested_credential_generation: 2,
    };
    expect(await marketplace.checkConnection('n1')).toBe(true);
    expect(live.calls[0]).toEqual(['integration_connection_test_v1', { p_connection_id: 'n1' }]);
  });
});

describe('refusals', () => {
  it.each([
    [
      'Activation requires a current-generation credential-presence check for each connection',
      'credentialCheckFirst',
    ],
    ['Connection reuse is restricted to the install scope by policy', 'connectionScope'],
    [
      'automation_asset_install_v1 private listings may only be installed by the owner scope',
      'privateListing',
    ],
    ['automation_asset_install_v1 target scope type client is not allowed by policy', 'targetScope'],
    ['Global marketplace reviewer required', 'denied'],
    ['Review is not pending', 'alreadyDecided'],
    ['Connection is revoked', 'revoked'],
    ['TypeError: Failed to fetch', 'unconfirmed'],
    ['something new', 'refused'],
  ])('%s', async (message, reason) => {
    live.error = { message };
    expect(
      await reasonOf(marketplace.decideReview({ reviewId: 'r1', decision: 'approved', notes: '' })),
    ).toBe(reason);
  });

  it('names what the source still needs', () => {
    const error = marketplace.marketplaceError(
      new Error(
        'automation_asset_create_listing_v1 manifest validation failed: ["placeholder var.delay is not declared in manifest.variable_schema"]',
      ),
    );
    expect(error).toMatchObject({ reason: 'undeclared', names: ['var.delay'] });
  });

  it('never reports success when the stored row does not match', async () => {
    live.results.automation_asset_review_decide_v1 = { ok: true, review_id: 'r1' };
    live.rows.automation_asset_reviews = { id: 'r1', review_status: 'pending' };
    expect(
      await reasonOf(marketplace.decideReview({ reviewId: 'r1', decision: 'approved', notes: '' })),
    ).toBe('unconfirmed');
  });
});

describe('provider sign-in', () => {
  const refuse = (code: string) => ({
    data: null,
    error: { context: Response.json({ ok: false, error: { code } }, { status: 409 }) },
  });

  it('sends only the connection, or the state and code, to the sign-in function', async () => {
    live.invoke.mockResolvedValueOnce({
      data: { ok: true, authorization_url: 'https://identity.example.test/authorize?state=x' },
      error: null,
    });
    expect(await marketplace.startSignIn('n1')).toBe('https://identity.example.test/authorize?state=x');
    live.invoke.mockResolvedValue({
      data: { ok: true, connection_id: 'n1', status: 'connected' },
      error: null,
    });
    expect(await marketplace.finishSignIn({ state: 's', code: 'c' })).toEqual({
      connectionId: 'n1',
      connected: true,
    });
    await marketplace.finishSignIn({ state: 's' });
    await marketplace.renewSignIn('n1');
    expect(live.invoke.mock.calls).toEqual([
      ['integration-connection-oauth', { body: { action: 'start', connection_id: 'n1' } }],
      ['integration-connection-oauth', { body: { action: 'callback', state: 's', code: 'c' } }],
      ['integration-connection-oauth', { body: { action: 'callback', state: 's', denied: true } }],
      ['integration-connection-oauth', { body: { action: 'refresh', connection_id: 'n1' } }],
    ]);
  });

  it.each([
    ['unchanged', true],
    ['reauth_required', false],
  ])('tells a sign-in that ended the connection from one that did not: %s', async (status, stillWorks) => {
    live.invoke.mockResolvedValue({ data: { ok: false, connection_id: 'n1', status }, error: null });
    expect(await marketplace.renewSignIn('n1')).toEqual({ connectionId: 'n1', connected: false, stillWorks });
  });

  it.each([
    ['oauth_not_configured', 'signInNotSetUp'],
    ['oauth_attempt_unconfirmed', 'signInExpired'],
    ['connection_not_authorized', 'denied'],
    ['anything', 'unconfirmed'],
  ])('%s', async (code, reason) => {
    live.invoke.mockResolvedValue(refuse(code));
    expect(await reasonOf(marketplace.startSignIn('n1'))).toBe(reason);
  });

  it('refuses an unsafe sign-in address', async () => {
    live.invoke.mockResolvedValue({
      data: { ok: true, authorization_url: 'javascript:alert(1)' },
      error: null,
    });
    expect(await reasonOf(marketplace.startSignIn('n1'))).toBe('unconfirmed');
  });
});
