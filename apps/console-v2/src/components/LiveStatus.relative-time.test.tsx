// LiveStatus.relative-time.test.tsx — #1453 (https://github.com/MasarX/masarx-platform/pull/1592#issuecomment-7375591661, finding 3): the live chip's time since the last
// sync goes through the shared relative-time rule (fmtRelative), in EN and AR. Expected text is
// written out by hand from a CI run on the .nvmrc Node.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import { renderWithProviders } from '../test/render';
import type { LiveState } from '@/lib/live-connection';
import { LiveChip } from './LiveStatus';

const NOW = Date.UTC(2026, 11, 3, 12);
const DAY = 86_400_000;
const live = (state: LiveState, syncedAt: number) => ({ state, syncedAt, pollMs: null, retry: vi.fn() });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

describe.each([
  { locale: 'en', title: 'Connected. Last change now.', detail: 'now', lastUpdate: 'last update 3d ago' },
  { locale: 'ar', title: 'متصل. آخر تغيير الآن.', detail: 'الآن', lastUpdate: 'آخر تحديث قبل 3 أيام' },
] as const)('LiveChip time since the last sync ($locale)', ({ locale, title, detail, lastUpdate }) => {
  it('live: under a minute reads as now in the title and the detail', () => {
    renderWithProviders(<LiveChip live={live('live', NOW - 30_000)} />, { locale });
    const chip = screen.getByTestId('live-chip');
    expect(chip.querySelector('[title]')).toHaveAttribute('title', title);
    expect(chip.querySelector('bdi')).toHaveTextContent(detail);
  });

  it('reconnecting: the last update counts days, not hours', () => {
    renderWithProviders(<LiveChip live={live('reconnecting', NOW - 3 * DAY)} />, { locale });
    expect(screen.getByTestId('live-chip')).toHaveTextContent(lastUpdate);
  });
});
