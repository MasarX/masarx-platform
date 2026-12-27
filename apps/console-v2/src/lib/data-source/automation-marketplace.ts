// automation-marketplace.ts: writes for the automation marketplace.
// Contracts: supabase/migrations/20261019022000_automation_marketplace_rpcs_v1.sql and
// 20261019024000_automation_marketplace_oauth_attempts_v1.sql. Each write reads the stored row back before it reports
// success. Secrets go one way: no result, error or log from this file carries one.
import {
  firstRpcRow,
  liveRpc,
  nextResourceId,
  objectRecord,
  RESOURCE_DATA,
  ui_get_resource_v1,
} from '../data-source';
import { getSupabaseClient } from '../supabase';

type Row = Record<string, unknown>;

export type AssetKind = 'workflow_template' | 'integration_plugin';
export type Visibility = 'private' | 'tenant_shared' | 'marketplace_public';
export type ScopeType = 'tenant' | 'client' | 'sender';
export type AuthType =
  'api_key' | 'bearer_token' | 'basic_auth' | 'hmac_shared_secret' | 'oauth2_authorization_code_pkce';

// The server's refusals, in the order they are recognised. Each reason has its own sentence in the catalog.
const REFUSALS = [
  ['revoked', /is revoked/i],
  ['credentialCheckFirst', /credential-presence check/i],
  [
    'connectionNotReady',
    /connection is not ready|connection is unavailable|ready nonexpired|available connections/i,
  ],
  ['connectionScope', /connection reuse is restricted|cannot move outside its install scope/i],
  ['connectionType', /auth type is not allowed/i],
  ['connectionMissing', /connection binding/i],
  ['provider', /provider is outside/i],
  ['undeclared', /placeholder \S+ is not/i],
  ['containsSecrets', /contains credentials|credential references/i],
  ['containsScope', /hardcoded scope/i],
  ['manifest', /manifest validation failed|not declared in manifest/i],
  ['visibility', /visibility \S+ is not allowed|public publishing is disabled/i],
  ['targetScope', /target scope/i],
  ['privateListing', /private listings|cannot cross tenant/i],
  ['notApproved', /approved listing version|must be approved|is incompatible with the install/i],
  ['olderVersion', /older (?:version|review)|downgrade/i],
  ['alreadyDecided', /review is not pending|not editable/i],
  ['sourceChanged', /source identity|listing kind/i],
  ['copyIsForked', /forked install/i],
  ['unresolvedValues', /resolved install values/i],
  ['activation', /activation/i],
  [
    'denied',
    /denied|not authori[sz]ed|permission|outside (?:the )?(?:actor|install)|is unavailable|reviewer required|capability/i,
  ],
  ['unconfirmed', /fetch|network|timeout|timed out|abort|load failed/i],
] as const;

const SIGN_IN_REFUSALS: Record<string, MarketplaceReason> = {
  oauth_not_configured: 'signInNotSetUp',
  origin_mismatch: 'signInNotSetUp',
  origin_not_allowed: 'signInNotSetUp',
  connection_not_authorized: 'denied',
  unauthorized: 'denied',
  oauth_attempt_unconfirmed: 'signInExpired',
};

export type MarketplaceReason = (typeof REFUSALS)[number][0] | 'signInNotSetUp' | 'signInExpired' | 'refused';

export class MarketplaceError extends Error {
  /** `names` lists the placeholders the server found undeclared; the author wrote them in the source. */
  constructor(
    readonly reason: MarketplaceReason,
    readonly names: string[] = [],
  ) {
    super(`automation marketplace: ${reason}`);
  }
}

export function marketplaceError(error: unknown): MarketplaceError {
  if (error instanceof MarketplaceError) return error;
  const message = error instanceof Error ? error.message : '';
  const reason = REFUSALS.find(([, pattern]) => pattern.test(message))?.[0] ?? 'refused';
  const names = [...message.matchAll(/placeholder ([\w.-]+) is not/g)].map((match) => match[1]!);
  return new MarketplaceError(reason, [...new Set(names)]);
}

const text = (value: unknown) => (typeof value === 'string' ? value : '');

/** Runs one RPC. Returns null in demo mode, where `demo` changes the in-memory rows instead. */
async function call(name: string, args: Row, demo: () => Row): Promise<Row> {
  let live: Awaited<ReturnType<typeof liveRpc>>;
  try {
    live = await liveRpc(name, args);
  } catch (error) {
    throw marketplaceError(error);
  }
  const result = live ? firstRpcRow<Row>(live.data) : demo();
  if (!result) throw new MarketplaceError('unconfirmed');
  return result;
}

function requireId(result: Row, key: string, expected?: string): string {
  const id = text(result[key]);
  if (result.ok !== true || !id || (expected && id !== expected)) throw new MarketplaceError('unconfirmed');
  return id;
}

async function readBack(resource: string, id: string, matches: (row: Row) => boolean): Promise<Row> {
  let row: Row | null;
  try {
    row = await ui_get_resource_v1<Row>(resource, id);
  } catch {
    throw new MarketplaceError('unconfirmed');
  }
  if (!row || row.id !== id || !matches(row)) throw new MarketplaceError('unconfirmed');
  return row;
}

// ---------- Demo rows ----------

const demoRows = (resource: string) => (RESOURCE_DATA()[resource] ?? []) as Row[];
const now = () => new Date().toISOString();

function demoRow(resource: string, id: unknown): Row {
  const row = demoRows(resource).find((candidate) => candidate.id === id);
  if (!row) throw new MarketplaceError('denied');
  return row;
}

// A new object, so cached rows never change underneath a screen.
function demoPatch(resource: string, id: unknown, patch: Row): void {
  const rows = demoRows(resource);
  rows[rows.indexOf(demoRow(resource, id))] = { ...demoRow(resource, id), updated_at: now(), ...patch };
}

function demoAdd(resource: string, row: Row): void {
  demoRows(resource).unshift({ created_at: now(), updated_at: now(), ...row });
}

function demoRelease(versionId: unknown, visibility: string, publication_status: string): void {
  demoPatch('automation_asset_listing_versions', versionId, { visibility, publication_status });
  const version = demoRow('automation_asset_listing_versions', versionId);
  const listing = demoRow('automation_asset_listings', version.listing_id);
  if (publication_status === 'approved' || listing.publication_status !== 'approved') {
    demoPatch('automation_asset_listings', listing.id, {
      visibility,
      publication_status,
      latest_listing_version_id: versionId,
    });
  }
}

// ---------- Listings ----------

export interface SaveListingInput {
  listingId?: string;
  kind: AssetKind;
  sourceId: string;
  title: string;
  summary: string;
  visibility: Visibility;
  manifest: Row;
  docs: Row;
}

/** Saves a draft version. A new listing is created when `listingId` is absent. */
export async function saveListingVersion(
  input: SaveListingInput,
): Promise<{ listingId: string; versionId: string }> {
  const result = await call(
    'automation_asset_create_listing_v1',
    {
      p_listing_id: input.listingId ?? null,
      p_asset_kind: input.kind,
      p_source_id: input.sourceId,
      p_title: input.title || null,
      p_summary: input.summary || null,
      p_visibility: input.visibility,
      p_manifest: input.manifest,
      p_docs: input.docs,
      p_metadata: {},
      p_notes: null,
    },
    () => {
      const listingId = input.listingId ?? nextResourceId('aal');
      const versionId = nextResourceId('aalv');
      const numbers = demoRows('automation_asset_listing_versions')
        .filter((row) => row.listing_id === listingId)
        .map((row) => Number(row.listing_version_no));
      const shared = { asset_kind: input.kind, visibility: input.visibility, publication_status: 'draft' };
      demoAdd('automation_asset_listing_versions', {
        ...shared,
        id: versionId,
        listing_id: listingId,
        listing_version_no: Math.max(0, ...numbers) + 1,
        source_snapshot_id: input.sourceId,
        manifest: input.manifest,
        docs: input.docs,
      });
      if (!input.listingId) {
        demoAdd('automation_asset_listings', {
          ...shared,
          id: listingId,
          title: input.title,
          summary: input.summary,
          latest_listing_version_id: versionId,
          owner_scope_type: 'tenant',
        });
      }
      return { ok: true, listing_id: listingId, listing_version_id: versionId };
    },
  );
  const listingId = requireId(result, 'listing_id', input.listingId);
  const versionId = requireId(result, 'listing_version_id');
  await readBack(
    'automation_asset_listing_versions',
    versionId,
    (row) => row.listing_id === listingId && row.publication_status === 'draft',
  );
  return { listingId, versionId };
}

export interface ReleaseVersionInput {
  versionId: string;
  visibility: Visibility;
  notes: string;
}

/** Publishes a draft, or sends it for review when everyone may use it. */
export async function releaseListingVersion({
  versionId,
  visibility,
  notes,
}: ReleaseVersionInput): Promise<'approved' | 'submitted'> {
  if (visibility === 'marketplace_public') {
    const result = await call(
      'automation_asset_submit_review_v1',
      {
        p_listing_version_id: versionId,
        p_submission_notes: notes || null,
      },
      () => {
        const reviewId = nextResourceId('aar');
        demoRelease(versionId, visibility, 'submitted');
        demoAdd('automation_asset_reviews', {
          id: reviewId,
          listing_version_id: versionId,
          review_status: 'pending',
          submission_notes: notes || null,
        });
        return { ok: true, listing_version_id: versionId, review_id: reviewId };
      },
    );
    requireId(result, 'listing_version_id', versionId);
    await readBack(
      'automation_asset_reviews',
      requireId(result, 'review_id'),
      (row) => row.listing_version_id === versionId && row.review_status === 'pending',
    );
    return 'submitted';
  }
  const result = await call(
    'automation_asset_publish_version_v1',
    {
      p_listing_version_id: versionId,
      p_visibility: visibility,
    },
    () => {
      demoRelease(versionId, visibility, 'approved');
      return { ok: true, listing_version_id: versionId };
    },
  );
  requireId(result, 'listing_version_id', versionId);
  await readBack(
    'automation_asset_listing_versions',
    versionId,
    (row) => row.publication_status === 'approved' && row.visibility === visibility,
  );
  return 'approved';
}

export interface ReviewDecisionInput {
  reviewId: string;
  decision: 'approved' | 'rejected';
  notes: string;
}

export async function decideReview({ reviewId, decision, notes }: ReviewDecisionInput): Promise<void> {
  const result = await call(
    'automation_asset_review_decide_v1',
    {
      p_review_id: reviewId,
      p_decision: decision,
      p_decision_notes: notes || null,
    },
    () => {
      const review = demoRow('automation_asset_reviews', reviewId);
      demoPatch('automation_asset_reviews', reviewId, {
        review_status: decision,
        decision_notes: notes || null,
        reviewed_at: now(),
      });
      demoRelease(review.listing_version_id, 'marketplace_public', decision);
      return { ok: true, review_id: reviewId };
    },
  );
  requireId(result, 'review_id', reviewId);
  await readBack('automation_asset_reviews', reviewId, (row) => row.review_status === decision);
}

// ---------- Installed copies ----------

export interface InstallInput {
  versionId: string;
  scopeType: ScopeType;
  scopeId: string;
  values: Row;
  connections: Record<string, string>;
  activate: boolean;
}

export async function installListing(input: InstallInput): Promise<string> {
  const result = await call(
    'automation_asset_install_v1',
    {
      p_listing_version_id: input.versionId,
      p_target_scope_type: input.scopeType,
      p_target_scope_id: input.scopeId,
      p_variable_values: input.values,
      p_connection_bindings: Object.fromEntries(
        Object.entries(input.connections).map(([key, id]) => [key, { connection_id: id }]),
      ),
      p_activate: input.activate,
    },
    () => {
      const version = demoRow('automation_asset_listing_versions', input.versionId);
      if (version.publication_status !== 'approved') throw new MarketplaceError('notApproved');
      const id = nextResourceId('aai');
      demoAdd('automation_asset_installs', {
        id,
        listing_id: version.listing_id,
        installed_from_listing_version_id: version.id,
        current_listing_version_id: version.id,
        asset_kind: version.asset_kind,
        target_scope_type: input.scopeType,
        target_scope_id: input.scopeId,
        install_status: 'installed',
        installed_resource_type: version.asset_kind,
        forked_at: null,
        upgrade_available: false,
        installed_at: now(),
        metadata: { activation_result: { activated: input.activate } },
      });
      for (const [variable_key, value] of Object.entries(input.values)) {
        demoAdd('automation_asset_install_variables', {
          id: nextResourceId('aiv'),
          install_id: id,
          variable_key,
          value,
        });
      }
      for (const [binding_key, connection_id] of Object.entries(input.connections)) {
        demoAdd('automation_asset_install_bindings', {
          id: nextResourceId('aib'),
          install_id: id,
          binding_key,
          connection_id,
          binding_type: 'connection',
        });
      }
      return { ok: true, install_id: id, activation_result: { activated: input.activate } };
    },
  );
  const installId = requireId(result, 'install_id');
  if (input.activate && objectRecord(result.activation_result).activated !== true)
    throw new MarketplaceError('unconfirmed');
  await readBack(
    'automation_asset_installs',
    installId,
    (row) =>
      row.install_status === 'installed' &&
      row.installed_from_listing_version_id === input.versionId &&
      row.target_scope_type === input.scopeType &&
      row.target_scope_id === input.scopeId,
  );
  return installId;
}

export interface UpgradePreview {
  fromVersionId: string;
  toVersionId: string;
  hasChanges: boolean;
  forked: boolean;
}

export async function previewUpgrade(installId: string): Promise<UpgradePreview> {
  const result = await call(
    'automation_asset_upgrade_preview_v1',
    {
      p_install_id: installId,
      p_target_listing_version_id: null,
    },
    () => {
      const install = demoRow('automation_asset_installs', installId);
      const target = demoRow('automation_asset_listings', install.listing_id).latest_listing_version_id;
      return {
        ok: true,
        install_id: installId,
        current_listing_version_id: install.current_listing_version_id,
        target_listing_version_id: target,
        has_changes: target !== install.current_listing_version_id,
        forked: Boolean(install.forked_at),
      };
    },
  );
  requireId(result, 'install_id', installId);
  return {
    fromVersionId: requireId(result, 'current_listing_version_id'),
    toVersionId: requireId(result, 'target_listing_version_id'),
    hasChanges: result.has_changes === true,
    forked: result.forked === true,
  };
}

/** Applies the version the operator saw in the preview. A plugin copy only gets the new version staged, not switched on. */
export async function applyUpgrade({
  installId,
  versionId,
}: {
  installId: string;
  versionId: string;
}): Promise<'applied' | 'staged'> {
  const result = await call(
    'automation_asset_upgrade_apply_v1',
    {
      p_install_id: installId,
      p_target_listing_version_id: versionId,
    },
    () => {
      const install = demoRow('automation_asset_installs', installId);
      const staged = install.asset_kind === 'integration_plugin' ? versionId : null;
      demoPatch('automation_asset_installs', installId, {
        current_listing_version_id: versionId,
        upgrade_available: false,
        metadata: { ...objectRecord(install.metadata), pending_plugin_version_id: staged },
      });
      return { ok: true, install_id: installId, staged_plugin_version_id: staged };
    },
  );
  requireId(result, 'install_id', installId);
  await readBack(
    'automation_asset_installs',
    installId,
    (row) => row.current_listing_version_id === versionId && row.install_status === 'installed',
  );
  return text(result.staged_plugin_version_id) ? 'staged' : 'applied';
}

export async function forkInstall({
  installId,
  reason,
}: {
  installId: string;
  reason: string;
}): Promise<void> {
  const result = await call(
    'automation_asset_fork_v1',
    {
      p_install_id: installId,
      p_reason: reason || null,
    },
    () => {
      demoPatch('automation_asset_installs', installId, {
        install_status: 'forked',
        forked_at: now(),
        upgrade_available: false,
      });
      return { ok: true, install_id: installId };
    },
  );
  requireId(result, 'install_id', installId);
  await readBack(
    'automation_asset_installs',
    installId,
    (row) => row.install_status === 'forked' && Boolean(row.forked_at),
  );
}

// ---------- Connections ----------

export interface CreateConnectionInput {
  scopeType: ScopeType;
  scopeId: string;
  providerId: string | null;
  providerKey: string;
  name: string;
  authType: AuthType;
  /** Absent for a provider sign-in, which stores its own credential later. */
  secret: Row | null;
  expiresAt: string | null;
}

export async function createConnection(input: CreateConnectionInput): Promise<string> {
  const status = input.secret ? 'ready' : 'draft';
  const result = await call(
    'integration_connection_upsert_v1',
    {
      p_connection_id: null,
      p_owner_scope_type: input.scopeType,
      p_owner_scope_id: input.scopeId,
      p_provider_id: input.providerId,
      p_provider_key: input.providerKey,
      p_name: input.name,
      p_auth_type: input.authType,
      p_config: null,
      p_oauth_metadata: null,
      p_metadata: null,
      p_secret_payload: input.secret,
      p_secret_storage_mode: 'vault',
      // A generated secret would come back in the response, so the operator always supplies it.
      p_generate_secret: false,
      p_expires_at: input.expiresAt,
    },
    () => {
      const id = nextResourceId('icn');
      demoAdd('integration_connections', {
        id,
        owner_scope_type: input.scopeType,
        owner_scope_id: input.scopeId,
        provider_id: input.providerId,
        provider_key: input.providerKey,
        name: input.name,
        auth_type: input.authType,
        status,
        secret_storage_mode: 'vault',
        credential_generation: input.secret ? 1 : 0,
        last_tested_credential_generation: null,
        last_tested_at: null,
        expires_at: input.expiresAt,
        revoked_at: null,
        last_rotated_at: input.secret ? now() : null,
      });
      return { ok: true, connection_id: id, status };
    },
  );
  const id = requireId(result, 'connection_id');
  await readBack(
    'integration_connections',
    id,
    (row) => row.status === status && row.owner_scope_id === input.scopeId && row.name === input.name,
  );
  return id;
}

/** Confirms that a credential is stored. The server does not contact the provider. Returns false when it finds none. */
export async function checkConnection(connectionId: string): Promise<boolean> {
  const result = await call('integration_connection_test_v1', { p_connection_id: connectionId }, () => {
    const row = demoRow('integration_connections', connectionId);
    const ok = row.status === 'ready';
    if (ok)
      demoPatch('integration_connections', connectionId, {
        last_tested_at: now(),
        last_tested_credential_generation: row.credential_generation,
      });
    return { ok, connection_id: connectionId, status: row.status };
  });
  if (result.connection_id !== connectionId) throw new MarketplaceError('unconfirmed');
  if (result.ok !== true) return false;
  await readBack(
    'integration_connections',
    connectionId,
    (row) => row.status === 'ready' && row.last_tested_credential_generation === row.credential_generation,
  );
  return true;
}

export interface RotateConnectionInput {
  connectionId: string;
  secret: Row;
  expiresAt: string | null;
}

export async function rotateConnection({
  connectionId,
  secret,
  expiresAt,
}: RotateConnectionInput): Promise<void> {
  const before = await readBack('integration_connections', connectionId, () => true);
  const generation = before.credential_generation;
  const result = await call(
    'integration_connection_rotate_v1',
    {
      p_connection_id: connectionId,
      p_secret_payload: secret,
      p_generate_secret: false,
      p_expires_at: expiresAt,
    },
    () => {
      const row = demoRow('integration_connections', connectionId);
      demoPatch('integration_connections', connectionId, {
        status: 'ready',
        credential_generation: Number(row.credential_generation) + 1,
        last_rotated_at: now(),
        expires_at: expiresAt ?? row.expires_at,
      });
      return { ok: true, connection_id: connectionId };
    },
  );
  requireId(result, 'connection_id', connectionId);
  await readBack(
    'integration_connections',
    connectionId,
    (row) => row.status === 'ready' && row.credential_generation !== generation,
  );
}

export async function revokeConnection({
  connectionId,
  reason,
}: {
  connectionId: string;
  reason: string;
}): Promise<void> {
  const result = await call(
    'integration_connection_revoke_v1',
    {
      p_connection_id: connectionId,
      p_notes: reason || null,
    },
    () => {
      demoPatch('integration_connections', connectionId, { status: 'revoked', revoked_at: now() });
      return { ok: true, connection_id: connectionId };
    },
  );
  requireId(result, 'connection_id', connectionId);
  await readBack(
    'integration_connections',
    connectionId,
    (row) => row.status === 'revoked' && Boolean(row.revoked_at),
  );
}

// ---------- Provider sign-in ----------

/** True when the platform owner has approved a sign-in setup for this connection's service. */
export async function isSignInSetUp(connectionId: string): Promise<boolean> {
  const result = await call(
    'integration_connection_oauth_context_v1',
    { p_connection_id: connectionId },
    () => ({ configured: false }),
  );
  return result.configured === true && result.connection_id === connectionId;
}

async function invokeSignIn(body: Row): Promise<Row> {
  const client = getSupabaseClient();
  if (!client) throw new MarketplaceError('signInNotSetUp');
  const { data, error } = await client.functions.invoke<Row>('integration-connection-oauth', { body });
  if (error) {
    const response = (error as { context?: Response }).context;
    const payload =
      typeof response?.json === 'function' ? objectRecord(await response.json().catch(() => null)) : {};
    throw new MarketplaceError(SIGN_IN_REFUSALS[text(objectRecord(payload.error).code)] ?? 'unconfirmed');
  }
  return objectRecord(data);
}

/** Returns the provider's sign-in address. */
export async function startSignIn(connectionId: string): Promise<string> {
  const result = await invokeSignIn({ action: 'start', connection_id: connectionId });
  const url = URL.parse(text(result.authorization_url));
  if (result.ok !== true || url?.protocol !== 'https:' || url.username || url.password)
    throw new MarketplaceError('unconfirmed');
  return url.href;
}

export interface ProviderReturn {
  state: string;
  /** Absent when the person refused access at the provider. */
  code?: string;
}

export interface SignInResult {
  connectionId: string;
  connected: boolean;
  /** Not connected this time, but the connection worked before and still does. */
  stillWorks?: boolean;
}

function signInResult(result: Row): SignInResult {
  const connectionId = text(result.connection_id);
  if (
    !connectionId ||
    (result.ok !== true && !['reauth_required', 'unchanged'].includes(text(result.status)))
  )
    throw new MarketplaceError('unconfirmed');
  if (result.ok === true) return { connectionId, connected: true };
  return { connectionId, connected: false, stillWorks: result.status === 'unchanged' };
}

export async function finishSignIn({ state, code }: ProviderReturn): Promise<SignInResult> {
  return signInResult(
    await invokeSignIn(
      code ? { action: 'callback', state, code } : { action: 'callback', state, denied: true },
    ),
  );
}

export async function renewSignIn(connectionId: string): Promise<SignInResult> {
  return signInResult(await invokeSignIn({ action: 'refresh', connection_id: connectionId }));
}
