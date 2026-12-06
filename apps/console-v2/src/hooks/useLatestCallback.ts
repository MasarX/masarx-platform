// useLatestCallback.ts — referentially stable callback backed by the latest closure.
//
// Lets effects (focus timers, keyboard listeners, imperative drawer refreshes)
// declare all dependencies honestly without restarting timers, re-subscribing
// DOM listeners, or triggering infinite render loops on every render.
import { useCallback, useLayoutEffect, useRef } from 'react';

export function useLatestCallback<TArgs extends unknown[], TResult>(
  fn: (...args: TArgs) => TResult,
): (...args: TArgs) => TResult {
  const ref = useRef(fn);
  useLayoutEffect(() => {
    ref.current = fn;
  });
  return useCallback((...args: TArgs) => ref.current(...args), []);
}
