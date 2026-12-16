// useUnmountTimeouts.ts — one-shot timers owned by a component (#2306).
//
// A `setTimeout` started from an event handler or a promise callback outlives
// its component unless something clears it. Its late callback then updates an
// unmounted screen, or fires after a test environment is torn down and fails
// the run with an unhandled error (#2304, #799). This hook tracks every timer
// it starts and clears the pending ones on unmount. A schedule call made after
// unmount, for example from a promise that settles later, starts no timer.
//
// Effect-scoped timers keep the plain `useEffect` pattern (start in the effect,
// clear in its cleanup); this hook is for timers started outside effects.
import { useCallback, useEffect, useRef } from 'react';

export type ScheduleTimeout = (callback: () => void, ms: number) => void;

export function useUnmountTimeouts(): ScheduleTimeout {
  const timers = useRef(new Set<number>());
  const mounted = useRef(true);
  useEffect(() => {
    const pending = timers.current;
    mounted.current = true;
    return () => {
      mounted.current = false;
      pending.forEach((timer) => window.clearTimeout(timer));
      pending.clear();
    };
  }, []);
  return useCallback<ScheduleTimeout>((callback, ms) => {
    if (!mounted.current) return;
    // eslint-disable-next-line console-v2/no-untracked-component-timeout -- This hook tracks each timer in timers.current and clears the set on unmount.
    const timer = window.setTimeout(() => {
      timers.current.delete(timer);
      callback();
    }, ms);
    timers.current.add(timer);
  }, []);
}
