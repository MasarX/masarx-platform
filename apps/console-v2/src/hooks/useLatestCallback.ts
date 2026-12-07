// useLatestCallback.ts — referentially stable callback backed by the latest closure.
//
// Lets effects (focus timers, keyboard listeners, imperative drawer refreshes)
// declare all dependencies honestly without restarting timers, re-subscribing
// DOM listeners, or triggering infinite render loops on every render.
import { useCallback, useLayoutEffect, useRef } from 'react';

type Callback<A extends unknown[], R> = (...args: A) => R;

export function useLatestCallback<A extends unknown[], R>(fn: Callback<A, R>): Callback<A, R> {
  const ref = useRef(fn);
  useLayoutEffect(() => {
    ref.current = fn;
  });
  return useCallback((...args: A) => ref.current(...args), []);
}
