// Regression tests for P1-3 (Dispatch route_run_status/pending_review lookup fallback)
// and P1-4 (LookupChip tone alignment with DataTable when live lookup rows omit `tone`).
import { afterEach, describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import * as ds from '@/lib/data-source';
import { resolveKnownLookupFallback, resolveLookupTone } from '@/lib/lookup-label';
import { statusLabel, statusTone } from '@/modules/operate/dispatch-model';
import { LookupChip } from '@/modules/operate/queue-ui';

afterEach(() => {
  localStorage.removeItem('console-v2.locale');
  ds.liveMetadataCache.lookups = {};
});

describe('route_run_status / pending_review lookup resolution (P1-3)', () => {
  it('resolves pending_review cleanly in EN and AR when live lookup_values omits the row', () => {
    ds.liveMetadataCache.lookups = {
      route_run_status: [
        { value: 'planned', label: 'Planned', metadata: {} },
        { value: 'in_progress', label: 'In Progress', metadata: {} },
        { value: 'completed', label: 'Completed', metadata: {} },
        { value: 'canceled', label: 'Canceled', metadata: {} },
      ],
    };

    localStorage.setItem('console-v2.locale', 'en');
    expect(statusLabel('route_run_status', 'pending_review')).toBe('Pending review');
    expect(statusTone('route_run_status', 'pending_review')).toBe('warn');
    expect(statusTone('route_run_status', 'in_progress')).toBe('info');
    expect(statusTone('route_run_status', 'completed')).toBe('good');

    localStorage.setItem('console-v2.locale', 'ar');
    expect(statusLabel('route_run_status', 'pending_review')).toBe('قيد المراجعة');
    expect(statusTone('route_run_status', 'pending_review')).toBe('warn');
    expect(resolveKnownLookupFallback('route_run_status', 'pending_review', 'ar')).toEqual({
      label: 'قيد المراجعة',
      tone: 'warn',
    });

    // Truly unknown values remain fail-closed so genuine configuration gaps stay visible.
    expect(statusLabel('route_run_status', 'nonexistent_status')).toBe(
      'route_run_status/nonexistent_status (missing)',
    );
    expect(statusTone('route_run_status', 'nonexistent_status')).toBe('danger');
  });
});

describe('LookupChip tone resolution when live rows omit tone (P1-4)', () => {
  it('renders Active driver status with chip--good (never chip--danger) in EN and AR', () => {
    ds.liveMetadataCache.lookups = {
      driver_status: [
        { value: 'active', label: 'Active', metadata: {} },
        { value: 'inactive', label: 'Inactive', metadata: {} },
        { value: 'suspended', label: 'Suspended', metadata: {} },
      ],
    };

    const { rerender } = renderWithProviders(<LookupChip category="driver_status" value="active" />, {
      locale: 'en',
    });
    const activeChip = screen.getByText('Active').closest('.chip');
    expect(activeChip).toHaveClass('chip--good');
    expect(activeChip).not.toHaveClass('chip--danger');

    rerender(<LookupChip category="driver_status" value="inactive" />);
    expect(screen.getByText('Inactive').closest('.chip')).toHaveClass('chip--neutral');

    rerender(<LookupChip category="driver_status" value="suspended" />);
    expect(screen.getByText('Suspended').closest('.chip')).toHaveClass('chip--danger');
  });

  it('defaults an existing lookup row without a tone to neutral rather than danger', () => {
    expect(resolveLookupTone('custom_category', 'custom_value', { metadata: {} })).toBe('neutral');
    expect(resolveLookupTone('driver_status', 'active', { metadata: {} })).toBe('good');
    expect(resolveLookupTone('driver_status', 'active', { tone: 'info', metadata: {} })).toBe('info');
    expect(resolveLookupTone('custom_category', 'unknown_value', null)).toBe('danger');
  });
});
