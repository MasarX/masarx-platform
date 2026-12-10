// unmount-timeouts-probe.ts — proves a module schedules its one-shot timers
// through `useUnmountTimeouts` and that none of them runs after unmount (#2306).
//
// Usage (the probe object must come from `vi.hoisted` so the mock sees it):
//   const timeoutProbe = vi.hoisted(() => ({
//     scheduled: [] as number[], fired: [] as number[],
//     onSchedule: undefined as ((ms: number) => void) | undefined,
//   }));
//   vi.mock('@/hooks/useUnmountTimeouts', async (importOriginal) => {
//     const { probedUnmountTimeoutsModule } = await import('@/test/helpers/unmount-timeouts-probe');
//     return probedUnmountTimeoutsModule(importOriginal, timeoutProbe);
//   });
//
// The probed hook delegates to the real one, so every other test in the file
// keeps the real timer behaviour. A test calls `unmountOnFirstSchedule` so the
// view unmounts the moment a timer is pending, then `expectNoTimerAfterUnmount`.
import { useCallback } from 'react';
import { act } from '@testing-library/react';
import { expect, vi } from 'vitest';
import type { ScheduleTimeout } from '@/hooks/useUnmountTimeouts';

export interface UnmountTimeoutsProbe {
  /** Delays passed to the hook, in call order. */
  scheduled: number[];
  /** Delays whose callbacks ran. */
  fired: number[];
  /** Runs right after each schedule call, with the timer already pending. */
  onSchedule: ((ms: number) => void) | undefined;
}

export function probeUnmountTimeouts(
  useReal: () => ScheduleTimeout,
  probe: UnmountTimeoutsProbe,
): () => ScheduleTimeout {
  return function useProbedUnmountTimeouts() {
    const schedule = useReal();
    return useCallback<ScheduleTimeout>(
      (callback, ms) => {
        probe.scheduled.push(ms);
        schedule(() => {
          probe.fired.push(ms);
          callback();
        }, ms);
        probe.onSchedule?.(ms);
      },
      [schedule],
    );
  };
}

/** Mock factory body: the real hook module with `useUnmountTimeouts` probed. */
export async function probedUnmountTimeoutsModule(
  importOriginal: () => Promise<unknown>,
  probe: UnmountTimeoutsProbe,
): Promise<{ useUnmountTimeouts: () => ScheduleTimeout }> {
  const actual = (await importOriginal()) as { useUnmountTimeouts: () => ScheduleTimeout };
  return { ...actual, useUnmountTimeouts: probeUnmountTimeouts(actual.useUnmountTimeouts, probe) };
}

export function resetUnmountTimeoutsProbe(probe: UnmountTimeoutsProbe): void {
  probe.scheduled.length = 0;
  probe.fired.length = 0;
  probe.onSchedule = undefined;
}

/** Unmounts the view the first time the module starts a timer. */
export function unmountOnFirstSchedule(probe: UnmountTimeoutsProbe, unmount: () => void): void {
  let unmounted = false;
  probe.onSchedule = () => {
    if (unmounted) return;
    unmounted = true;
    unmount();
  };
}

/**
 * Call with Vitest fake timers installed, after the view unmounted with a
 * probed timer pending. Runs every timer still queued and asserts none of the
 * module's timers fired and nothing is left behind.
 */
export async function expectNoTimerAfterUnmount(probe: UnmountTimeoutsProbe): Promise<void> {
  await act(async () => {
    await vi.runOnlyPendingTimersAsync();
  });
  expect(probe.fired).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
}
