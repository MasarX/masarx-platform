// The API keys clients made for their own systems, and whether they may have any. A secret is never read here.
import type { ApiKeyLimits, ApiKeyScopeLabel, UsageArgs } from '@masarx/ui/client-api-key-usage';
import { liveRpc, sleep } from '../data-source';

export interface ClientApiKey extends Record<string, unknown>, ApiKeyLimits {
  id: string;
  name: string;
  prefix: string;
  rights: string[];
  client_id: string;
  client_name: string | null;
  sender_name: string | null;
  owner_name: string | null;
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
  stopped_at: string | null;
  replaced: boolean;
  rate_limit_per_hour: number;
  /** Why the key does not work now; null when it works. */
  problem: string | null;
}
export interface ClientApiKeyList {
  scopes?: ApiKeyScopeLabel[];
  enabled: boolean;
  /** This client, or without a client this organization, has its own on or off. */
  own_setting: boolean;
  clients_with_own_setting: number;
  total: number;
  items: ClientApiKey[];
}
/** The keys of one client, or without a client those of the whole organization. */
export interface ClientApiKeyScope {
  organizationId: string;
  clientId?: string;
}

export const KEYS_SHOWN = 200;

const scopeArgs = ({ organizationId, clientId }: ClientApiKeyScope) =>
  clientId ? { client_id: clientId } : { organization_id: organizationId };

// Demo mode keeps the answers in memory, so a change is still there when the panel opens again.
const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
const demoKey = (values: Partial<ClientApiKey>): ClientApiKey => ({
  id: 'demo-key-1',
  name: 'Online shop',
  prefix: 'mxk_demo0001',
  rights: ['shipments.create', 'shipments.read'],
  client_id: 'cl_exampleparcel_ksa',
  client_name: 'Exampleparcel KSA',
  sender_name: null,
  owner_name: 'Demo User',
  created_at: hoursAgo(720),
  last_used_at: hoursAgo(1),
  expires_at: null,
  stopped_at: null,
  replaced: false,
  rate_limit_per_hour: 1000,
  problem: null,
  ...values,
});
let demoOrganizationOn = true;
const demoClientOn = new Map<string, boolean>();
const demoKeys = [
  demoKey({}),
  demoKey({
    id: 'demo-key-2',
    name: 'Old warehouse system',
    prefix: 'mxk_demo0002',
    rights: ['shipments.read'],
    last_used_at: null,
    stopped_at: hoursAgo(48),
    problem: 'stopped',
  }),
];
const demoOn = (clientId?: string) =>
  (clientId ? demoClientOn.get(clientId) : undefined) ?? demoOrganizationOn;

export async function listClientApiKeys(scope: ClientApiKeyScope): Promise<ClientApiKeyList> {
  const live = await liveRpc<ClientApiKeyList>('client_api_keys_list_v1', {
    p_args: { ...scopeArgs(scope), limit: KEYS_SHOWN },
  });
  if (live) {
    if (!live.data) throw new Error('client_api_keys_list_v1 returned nothing');
    return live.data;
  }
  await sleep(40);
  const { clientId } = scope;
  const items = demoKeys
    .filter((key) => !clientId || key.client_id === clientId)
    .map((key) => ({ ...key, problem: key.problem ?? (demoOn(key.client_id) ? null : 'off') }));
  return {
    enabled: demoOn(clientId),
    own_setting: clientId ? demoClientOn.has(clientId) : true,
    clients_with_own_setting: demoClientOn.size,
    total: items.length,
    items,
  };
}

export async function loadClientApiKeyUsage(p_args: UsageArgs) {
  const live = await liveRpc('client_api_keys_usage_v1', { p_args });
  return live?.data;
}

export async function stopClientApiKey(keyId: string, reason: string): Promise<void> {
  if (await liveRpc('client_api_keys_stop_v1', { p_args: { key_id: keyId, reason: reason || null } })) return;
  await sleep(40);
  const key = demoKeys.find((entry) => entry.id === keyId);
  if (!key) throw new Error('client_api_keys:not_allowed');
  Object.assign(key, { stopped_at: hoursAgo(0), problem: 'stopped' });
}

/** Null makes a client follow its organization again. */
export async function switchClientApiKeys(scope: ClientApiKeyScope, enabled: boolean | null): Promise<void> {
  if (await liveRpc('client_api_keys_switch_v1', { p_args: { ...scopeArgs(scope), enabled } })) return;
  await sleep(40);
  if (!scope.clientId) demoOrganizationOn = enabled === true;
  else if (enabled === null) demoClientOn.delete(scope.clientId);
  else demoClientOn.set(scope.clientId, enabled);
}

/** The reason the server gave, such as `not_allowed`; null when it gave none. */
export function clientApiKeyRefusal(error: unknown): string | null {
  const message = error instanceof Error ? error.message : '';
  return /\bclient_api_keys:([a-z_]+)/.exec(message)?.[1] ?? null;
}
