// route-load-scan.test.ts: the server's planned-only load scan refusal (#2186) gets its own message in both languages.
import { describe, expect, it } from 'vitest';
import { englishT } from '@/lib/i18n';
import ar from '@/lib/seed-raw/i18n/areas/ar/dispatch';
import { isRouteLoadNotPlannedError, routeLoadScanFailureKey } from './route-load-scan';

describe('route load scan refusal', () => {
  it('recognises the writer code from the live RPC error and from a raw PostgREST error', () => {
    expect(isRouteLoadNotPlannedError(new Error('route_load_not_planned'))).toBe(true);
    expect(
      isRouteLoadNotPlannedError({ code: '23514', message: 'x', details: 'route_load_not_planned' }),
    ).toBe(true);
    expect(isRouteLoadNotPlannedError(new Error('Load scan failed'))).toBe(false);
    expect(isRouteLoadNotPlannedError(null)).toBe(false);
  });

  it('keeps the fallback toast for every other failure', () => {
    expect(
      routeLoadScanFailureKey(new Error('route_load_not_planned'), 'dispatch.toast.loadScanFailed'),
    ).toBe('dispatch.toast.loadScanRouteNotPlanned');
    expect(routeLoadScanFailureKey(new Error('network'), 'dispatch.toast.unexpectedFailed')).toBe(
      'dispatch.toast.unexpectedFailed',
    );
  });

  it('has English and Arabic copy for the refusal', () => {
    expect(englishT('dispatch.toast.loadScanRouteNotPlanned')).toMatch(/no longer planned/);
    expect(ar.dispatch.toast.loadScanRouteNotPlanned).toBeTruthy();
    expect(ar.dispatch.toast.loadScanRouteNotPlanned).not.toBe(
      englishT('dispatch.toast.loadScanRouteNotPlanned'),
    );
  });
});
