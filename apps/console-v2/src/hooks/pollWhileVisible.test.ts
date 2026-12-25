import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pollWhileVisible } from './pollWhileVisible';

function setHidden(hidden: boolean) {
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(hidden);
  document.dispatchEvent(new Event('visibilitychange'));
}

describe('pollWhileVisible', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('rests while the tab is hidden and catches up once when it shows again', () => {
    const refresh = vi.fn();
    const stop = pollWhileVisible(refresh, 1000);
    vi.advanceTimersByTime(2000);
    expect(refresh).toHaveBeenCalledTimes(2);

    setHidden(true);
    vi.advanceTimersByTime(60_000);
    expect(refresh).toHaveBeenCalledTimes(2);

    setHidden(false);
    expect(refresh).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(1000);
    expect(refresh).toHaveBeenCalledTimes(4);

    setHidden(true);
    setHidden(false);
    expect(refresh).toHaveBeenCalledTimes(4);

    stop();
    vi.advanceTimersByTime(5000);
    expect(refresh).toHaveBeenCalledTimes(4);
  });
});
