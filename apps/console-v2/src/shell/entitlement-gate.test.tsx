import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ReadOnlyGate } from '../../../../packages/ui/src/entitlement';

describe('ReadOnlyGate', () => {
  it.each(['hard_limit', 'past_due', 'suspended'] as const)(
    'blocks descendant actions for %s while keeping recovery available',
    (state) => {
      const onMutate = vi.fn();
      render(
        <ReadOnlyGate
          summary={{ state, recovery_href: '/portal/billing' }}
          copy={{ [state]: { title: 'Read only', body: 'Restore billing to continue.' } }}
          recoveryLabel="Review billing"
        >
          <button type="button" onClick={onMutate}>
            Create shipment
          </button>
        </ReadOnlyGate>,
      );

      fireEvent.click(screen.getByRole('button', { name: 'Create shipment' }));
      expect(onMutate).not.toHaveBeenCalled();
      expect(screen.getByRole('link', { name: 'Review billing' })).toHaveAttribute('href', '/portal/billing');
    },
  );

  it.each(['healthy', 'soft_limit', 'trial'] as const)(
    'keeps operational actions enabled for %s',
    (state) => {
      const onMutate = vi.fn();
      render(
        <ReadOnlyGate summary={{ state, recovery_href: '/portal/billing' }}>
          <button type="button" onClick={onMutate}>
            Create shipment
          </button>
        </ReadOnlyGate>,
      );

      fireEvent.click(screen.getByRole('button', { name: 'Create shipment' }));
      expect(onMutate).toHaveBeenCalledTimes(1);
    },
  );
});
