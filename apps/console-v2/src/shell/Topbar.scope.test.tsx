// Topbar.scope.test.tsx: the top bar shows one scope control, whoever is signed in.
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@tanstack/react-router', async () => {
  const actual = await vi.importActual<typeof import('@tanstack/react-router')>('@tanstack/react-router');
  return {
    ...actual,
    useLocation: () => ({ pathname: '/', search: '' }),
    useRouter: () => ({ navigate: vi.fn() }),
  };
});

import { renderWithProviders } from '@/test/render';
import { Topbar } from './Topbar';

const scope = { tenant: { id: 'org_test', label: 'Test Logistics', rank: 2 as const } };

describe('Topbar scope control', () => {
  it('gives platform users the organization switcher only', () => {
    renderWithProviders(<Topbar />, {
      identity: {
        user: { access_scope_type: 'platform', access_scope_id: null },
        capabilities: ['all'],
        scope,
      },
    });
    expect(screen.getByRole('button', { name: /active tenant/i })).toHaveTextContent('Test Logistics');
    expect(screen.getAllByText('Test Logistics')).toHaveLength(1);
  });

  it('shows other users where they work, as text when there is nothing to switch', () => {
    renderWithProviders(<Topbar />, {
      identity: {
        user: { access_scope_type: 'tenant', access_scope_id: null },
        capabilities: ['shipments.read'],
        scope,
      },
    });
    expect(screen.getAllByText('Test Logistics')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /Test Logistics/ })).not.toBeInTheDocument();
  });

  it('replaces an unreachable tenant logo with the deterministic brand mark', async () => {
    renderWithProviders(<Topbar />, {
      identity: {
        user: { access_scope_type: 'tenant', access_scope_id: null },
        capabilities: ['all'],
        scope: { tenant: { id: 'org_rashed', label: 'Rashed Logistics', rank: 2 } },
      },
    });

    const logo = await waitFor(() => {
      const image = document.querySelector<HTMLImageElement>('.brand-mark img');
      if (!image) throw new Error('tenant logo has not rendered');
      return image;
    });
    fireEvent.error(logo);

    await waitFor(() => {
      expect(document.querySelector('.brand-mark img')).not.toBeInTheDocument();
      expect(document.querySelector('.brand-mark svg')).toBeInTheDocument();
    });
  });
});
