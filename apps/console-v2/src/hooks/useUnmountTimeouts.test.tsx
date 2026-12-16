// useUnmountTimeouts.test.tsx — #2306: one-shot timers started outside
// effects are cleared on unmount and never run against an unmounted component.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useUnmountTimeouts } from './useUnmountTimeouts';

describe('useUnmountTimeouts (#2306)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs a scheduled callback after its delay while mounted', () => {
    const callback = vi.fn();
    const { result } = renderHook(() => useUnmountTimeouts());
    act(() => {
      result.current(callback, 500);
    });
    expect(vi.getTimerCount()).toBe(1);

    act(() => {
      vi.advanceTimersByTime(499);
    });
    expect(callback).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(callback).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears every pending timer on unmount so no callback runs afterwards', () => {
    const first = vi.fn();
    const second = vi.fn();
    const { result, unmount } = renderHook(() => useUnmountTimeouts());
    act(() => {
      result.current(first, 750);
      result.current(second, 8000);
    });
    expect(vi.getTimerCount()).toBe(2);

    unmount();
    expect(vi.getTimerCount()).toBe(0);
    vi.runAllTimers();
    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
  });

  it('starts no timer when scheduled after unmount', () => {
    const late = vi.fn();
    const { result, unmount } = renderHook(() => useUnmountTimeouts());
    const schedule = result.current;
    unmount();

    schedule(late, 0);
    expect(vi.getTimerCount()).toBe(0);
    vi.runAllTimers();
    expect(late).not.toHaveBeenCalled();
  });

  it('forgets a timer once it fired, so unmount clears only pending ones', () => {
    const setSpy = vi.spyOn(window, 'setTimeout');
    const clearSpy = vi.spyOn(window, 'clearTimeout');
    const { result, unmount } = renderHook(() => useUnmountTimeouts());
    act(() => {
      result.current(() => undefined, 10);
      result.current(() => undefined, 1000);
    });
    const timerFor = (ms: number) =>
      setSpy.mock.results[setSpy.mock.calls.findIndex((call) => call[1] === ms)]?.value;
    const firedTimer = timerFor(10);
    const pendingTimer = timerFor(1000);
    expect(firedTimer).toBeDefined();
    expect(pendingTimer).toBeDefined();
    act(() => {
      vi.advanceTimersByTime(10);
    });
    clearSpy.mockClear();

    unmount();
    const cleared = clearSpy.mock.calls.map((call) => call[0]);
    expect(cleared).toContain(pendingTimer);
    expect(cleared).not.toContain(firedTimer);
    expect(vi.getTimerCount()).toBe(0);
    setSpy.mockRestore();
    clearSpy.mockRestore();
  });

  it('returns the same schedule function across renders', () => {
    const { result, rerender } = renderHook(() => useUnmountTimeouts());
    const first = result.current;
    rerender();
    expect(result.current).toBe(first);
  });
});
