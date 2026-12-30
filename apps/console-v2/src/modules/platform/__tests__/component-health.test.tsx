import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import * as api from '@/lib/api';
import { ComponentHealthModule } from '@/modules/platform/component-health';
import { renderWithProviders } from '@/test/render';

const storage = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(key, value);
    },
    removeItem: (key: string) => {
      storage.delete(key);
    },
    clear: () => storage.clear(),
  },
  writable: true,
});

const components = [
  {
    id: 'component-api',
    organization_id: null,
    component_key: 'api',
    name_en: 'API',
    name_ar: 'واجهة API',
    description_en: 'Core API',
    description_ar: 'واجهة API الأساسية',
    is_public: true,
    sort_order: 10,
    status: 'operational' as const,
  },
];

afterEach(() => vi.restoreAllMocks());
beforeEach(() => vi.stubGlobal('localStorage', globalThis.localStorage));

describe('ComponentHealthModule', () => {
  it('renders health rows and publishes an append-only observation', async () => {
    vi.spyOn(api, 'component_health_registry_list_v1').mockResolvedValue({ components });
    const append = vi
      .spyOn(api, 'component_health_observation_append_v1')
      .mockResolvedValue({ ok: true, id: 'obs-1', status: 'degraded' });
    renderWithProviders(<ComponentHealthModule />, {
      identity: {
        capabilities: ['observability.read', 'system.write'],
        user: { access_scope_type: 'platform' },
      },
    });
    expect(await screen.findByTestId('component-health-row-api')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Publish status' }));
    fireEvent.change(await screen.findByRole('combobox'), { target: { value: 'degraded' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(append).toHaveBeenCalledWith({ component_id: 'component-api', status: 'degraded' }),
    );
  });

  it('keeps the operator surface localized in Arabic', async () => {
    vi.spyOn(api, 'component_health_registry_list_v1').mockResolvedValue({ components });
    renderWithProviders(<ComponentHealthModule />, {
      locale: 'ar',
      identity: { capabilities: ['observability.read'], user: { access_scope_type: 'tenant' } },
    });
    expect(await screen.findByRole('heading', { name: 'صحة المكونات' })).toBeInTheDocument();
    expect(screen.getByText('عام')).toBeInTheDocument();
  });
});
