// The zone the signed-in person reads times in. Null means the zone of the organization.
import { liveRpc, sleep } from '../data-source';

let demoZone: string | null = null;

export async function readMyTimeZone(): Promise<string | null> {
  const live = await liveRpc<{ timezone?: string | null }>('my_timezone_v1');
  if (live) return live.data?.timezone ?? null;
  await sleep(40);
  return demoZone;
}

export async function saveMyTimeZone(zone: string | null): Promise<void> {
  if (await liveRpc('my_timezone_set_v1', { p_timezone: zone })) return;
  await sleep(40);
  demoZone = zone;
}
