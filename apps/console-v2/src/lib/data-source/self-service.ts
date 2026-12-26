// The signed-in person's own account, and what was sent to one client's system with its signing key.
import { liveRpc, sleep } from '../data-source';

export interface MyAccount {
  email: string | null;
  full_name: string | null;
  phone_number: string | null;
  /** The person entered a code that was sent to this number. */
  phone_confirmed: boolean;
  language: string | null;
  /** Channels chosen for each event. */
  notices: Record<string, string[]>;
  events: string[];
  channels: string[];
}
export type MyAccountChange = Partial<Pick<MyAccount, 'full_name' | 'phone_number' | 'language' | 'notices'>>;

export interface ClientUpdatesState {
  url: string | null;
  signing: boolean;
  signing_since: string | null;
  previous_key_until: string | null;
}

export interface ClientUpdateDelivery extends Record<string, unknown> {
  id: string;
  created_at: string;
  completed_at: string | null;
  state: 'delivered' | 'failed' | 'sending' | 'skipped';
  response_code: number | null;
  latency_ms: number | null;
  problem: string | null;
  kind: 'test' | 'internal' | 'partner';
  retry_of: string | null;
  shipment_status: string | null;
  tracking_number: string | null;
}

export const DELIVERIES_SHOWN = 200;

// Demo mode keeps the answers in memory, so a change is still there when the panel opens again.
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
let demoAccount: MyAccount = {
  email: 'demo@example.test',
  full_name: 'Demo User',
  phone_number: null,
  phone_confirmed: false,
  language: 'en',
  notices: { task_assigned: ['email'] },
  events: ['task_assigned', 'request_assigned'],
  channels: ['email', 'whatsapp', 'sms'],
};
const demoKeys = new Map<string, { since: string; previousUntil: string | null }>();
const demoDeliveries = new Map<string, ClientUpdateDelivery[]>();

const demoDelivery = (values: Partial<ClientUpdateDelivery>): ClientUpdateDelivery => ({
  id: crypto.randomUUID(),
  created_at: minutesAgo(0),
  completed_at: null,
  state: 'delivered',
  response_code: 200,
  latency_ms: 240,
  problem: null,
  kind: 'internal',
  retry_of: null,
  shipment_status: null,
  tracking_number: null,
  ...values,
});

function demoList(clientId: string): ClientUpdateDelivery[] {
  let rows = demoDeliveries.get(clientId);
  if (!rows) {
    rows = [
      demoDelivery({
        created_at: minutesAgo(12),
        shipment_status: 'delivered',
        tracking_number: 'DEMO-1001',
      }),
      demoDelivery({
        created_at: minutesAgo(40),
        state: 'failed',
        response_code: 500,
        problem: 'refused',
        kind: 'partner',
        shipment_status: 'out_for_delivery',
        tracking_number: 'DEMO-1002',
      }),
    ];
    demoDeliveries.set(clientId, rows);
  }
  return rows;
}

export async function readMyAccount(): Promise<MyAccount> {
  const live = await liveRpc<MyAccount>('my_account_v1');
  if (live) {
    if (!live.data) throw new Error('my_account_v1 returned nothing');
    return live.data;
  }
  await sleep(40);
  return structuredClone(demoAccount);
}

export async function saveMyAccount(change: MyAccountChange): Promise<void> {
  if (await liveRpc('my_account_update_v1', { p_args: change })) return;
  await sleep(40);
  const samePhone = change.phone_number === undefined || change.phone_number === demoAccount.phone_number;
  demoAccount = {
    ...demoAccount,
    ...structuredClone(change),
    phone_confirmed: samePhone && demoAccount.phone_confirmed,
  };
}

/** Throws the reason when the server answers that it did not do it. */
async function askPhoneCode(rpc: string, args: Record<string, string>): Promise<boolean> {
  const live = await liveRpc<{ ok: boolean; error?: { code?: string } }>(rpc, { p_args: args });
  if (live && live.data?.ok !== true) throw new Error(`my_account:${live.data?.error?.code ?? 'unknown'}`);
  return live !== null;
}

export async function sendPhoneCode(channel: string): Promise<void> {
  if (!(await askPhoneCode('my_account_phone_code_send_v1', { channel }))) await sleep(40);
}

/** Demo mode sends nothing and takes any six digits. */
export async function confirmPhoneCode(code: string): Promise<void> {
  if (await askPhoneCode('my_account_phone_code_confirm_v1', { code })) return;
  await sleep(40);
  if (!/^\d{6}$/.test(code)) throw new Error('my_account:code_wrong');
  demoAccount = { ...demoAccount, phone_confirmed: true };
}

export async function readClientUpdatesState(clientId: string): Promise<ClientUpdatesState> {
  const live = await liveRpc<ClientUpdatesState>('client_updates_read_v1', {
    p_args: { client_id: clientId },
  });
  if (live) {
    if (!live.data) throw new Error('client_updates_read_v1 returned nothing');
    return live.data;
  }
  await sleep(40);
  const key = demoKeys.get(clientId);
  return {
    url: 'https://client.example.test/updates',
    signing: Boolean(key),
    signing_since: key?.since ?? null,
    previous_key_until: key?.previousUntil ?? null,
  };
}

export async function listClientUpdateDeliveries(
  clientId: string,
): Promise<{ total: number; items: ClientUpdateDelivery[] }> {
  const live = await liveRpc<{ total?: number; items?: ClientUpdateDelivery[] }>(
    'client_updates_deliveries_v1',
    { p_args: { client_id: clientId, limit: DELIVERIES_SHOWN } },
  );
  if (live) {
    const items = Array.isArray(live.data?.items) ? live.data.items : [];
    return { total: live.data?.total ?? items.length, items };
  }
  await sleep(40);
  const items = [...demoList(clientId)];
  return { total: items.length, items };
}

export async function sendClientUpdateTest(clientId: string): Promise<void> {
  if (await liveRpc('client_updates_test_v1', { p_args: { client_id: clientId } })) return;
  await sleep(40);
  demoList(clientId).unshift(demoDelivery({ kind: 'test' }));
}

export async function retryClientUpdate(clientId: string, deliveryId: string): Promise<void> {
  if (await liveRpc('client_updates_retry_v1', { p_args: { client_id: clientId, delivery_id: deliveryId } }))
    return;
  await sleep(40);
  const rows = demoList(clientId);
  const failed = rows.find((row) => row.id === deliveryId);
  if (!failed) throw new Error('client_updates:delivery_not_found');
  rows.unshift(
    demoDelivery({
      kind: failed.kind,
      retry_of: failed.id,
      shipment_status: failed.shipment_status,
      tracking_number: failed.tracking_number,
    }),
  );
}

/** Returns the new key. It is shown once and cannot be read again. */
export async function rotateClientUpdateKey(clientId: string): Promise<string> {
  const live = await liveRpc<{ secret?: string }>('client_updates_rotate_key_v1', {
    p_args: { client_id: clientId },
  });
  if (live) {
    if (!live.data?.secret) throw new Error('client_updates_rotate_key_v1 returned no key');
    return live.data.secret;
  }
  await sleep(40);
  demoKeys.set(clientId, {
    since: minutesAgo(0),
    previousUntil: demoKeys.has(clientId) ? minutesAgo(-24 * 60) : null,
  });
  return `demo_${crypto.randomUUID()}`;
}

export async function removeClientUpdateKey(clientId: string): Promise<void> {
  if (await liveRpc('client_updates_remove_key_v1', { p_args: { client_id: clientId } })) return;
  await sleep(40);
  demoKeys.delete(clientId);
}

/** The reason the server gave, such as `invalid_phone`; null when it gave none. */
export function selfServiceRefusal(error: unknown): string | null {
  const message = error instanceof Error ? error.message : '';
  return /\b(?:my_account|client_updates):([a-z_]+)/.exec(message)?.[1] ?? null;
}
