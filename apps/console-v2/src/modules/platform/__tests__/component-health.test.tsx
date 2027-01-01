import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import * as api from '@/lib/api';
import { IdentityProvider, type IdentityProviderMockValue } from '@/lib/identity';
import { DISPLAY_TIME_ZONE } from '@/lib/i18n';
import { zonedDateTimeInputToUtc } from '@/lib/date-input';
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

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  storage.clear();
});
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

const operator: IdentityProviderMockValue = {
  capabilities: ['observability.read', 'system.write'],
  user: { id: 'operator', access_scope_type: 'platform' },
};
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const fill = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const titles = () => {
  fill('English title', 'Alerts');
  fill('Arabic title', 'تنبيهات');
};

it('creates from empty, rejects a duplicate key, and preserves metadata on a visibility edit', async () => {
  vi.spyOn(api, 'component_health_registry_list_v1')
    .mockResolvedValueOnce({ components: [] })
    .mockResolvedValue({ components });
  const upsert = vi
    .spyOn(api, 'component_health_registry_upsert_v1')
    .mockResolvedValue({ ok: true, id: components[0].id });
  renderWithProviders(<ComponentHealthModule />, { identity: operator });
  await screen.findByText('No health components are configured.');
  click('Add component');
  fill('Component key', 'api');
  titles();
  click('Save');
  await screen.findByTestId('component-health-row-api');
  expect(upsert).toHaveBeenCalledWith({
    component_key: 'api',
    organization_id: null,
    name_en: 'Alerts',
    name_ar: 'تنبيهات',
    description_en: '',
    description_ar: '',
    sort_order: 0,
    is_public: false,
  });
  click('Add component');
  titles();
  fill('Component key', 'api');
  click('Save');
  expect(screen.getByRole('alert')).toHaveTextContent('already in use');
  expect(upsert).toHaveBeenCalledTimes(1);
  click('Cancel');
  click('Edit component');
  expect(screen.getByLabelText('Component key')).toHaveAttribute('readonly');
  fireEvent.click(screen.getByLabelText('Show on the public status page'));
  click('Save');
  const { id: _id, status: _status, ...metadata } = components[0];
  await waitFor(() => expect(upsert).toHaveBeenLastCalledWith({ ...metadata, is_public: false }));
});

it('rejects missing titles, past and reversed windows and fails closed on a negative acknowledgement', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2030-01-02T00:00:00Z'));
  vi.spyOn(api, 'component_health_registry_list_v1').mockResolvedValue({ components });
  const save = vi
    .spyOn(api, 'component_health_maintenance_upsert_v1')
    .mockResolvedValue({ ok: false, id: '' });
  renderWithProviders(<ComponentHealthModule />, { identity: operator });
  await screen.findByTestId('component-health-row-api');
  click('Schedule maintenance');
  click('Save');
  expect(screen.getByRole('alert')).toHaveTextContent('Enter both');
  titles();
  fill('Ends at', '2030-01-06T12:00');
  for (const input of ['2029-01-01T10:00', '2030-01-06T12:00', '2030-01-06T13:00']) {
    fill('Starts at', input);
    click('Save');
    expect(screen.getByRole('alert')).toHaveTextContent('future start');
  }
  expect(save).not.toHaveBeenCalled();
  fill('Starts at', '2030-01-06T09:20');
  click('Save');
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not save');
  expect(save).toHaveBeenCalledWith({
    component_id: components[0].id,
    title_en: 'Alerts',
    title_ar: 'تنبيهات',
    status: 'scheduled',
    starts_at: zonedDateTimeInputToUtc('2030-01-06T09:20', DISPLAY_TIME_ZONE),
    ends_at: zonedDateTimeInputToUtc('2030-01-06T12:00', DISPLAY_TIME_ZONE),
  });
  expect(screen.queryByText('Changes saved.')).toBeNull();
});

it('keeps incident summaries and the original maintenance window on closure', async () => {
  const event = {
    component_id: components[0].id,
    title_en: 'Delay',
    title_ar: 'تأخير',
    summary_en: 'Slow',
    summary_ar: 'بطء',
  };
  const incident = { ...event, id: 'incident' };
  const window = { ...event, id: 'window', starts_at: '2032-05-01T10:00Z', ends_at: '2032-05-02T12:00Z' };
  vi.spyOn(api, 'component_health_registry_list_v1').mockResolvedValue({
    components,
    incidents: [{ ...incident, status: 'active', started_at: window.starts_at }],
    maintenance: [{ ...window, status: 'scheduled' }],
  });
  const resolve = vi
    .spyOn(api, 'component_health_incident_upsert_v1')
    .mockResolvedValue({ ok: true, id: incident.id });
  const cancel = vi
    .spyOn(api, 'component_health_maintenance_upsert_v1')
    .mockResolvedValue({ ok: true, id: window.id });
  renderWithProviders(<ComponentHealthModule />, { identity: operator });
  await screen.findByText('Active');
  click('Resolve incident');
  await screen.findByText('Changes saved.');
  expect(resolve).toHaveBeenCalledWith({ ...incident, status: 'resolved' });
  click('Cancel maintenance');
  await waitFor(() => expect(cancel).toHaveBeenCalledWith({ ...window, status: 'cancelled' }));
});

it('drops selection on scope changes, separates visits and reads nothing when access is revoked', async () => {
  const tenant = (id: string) => ({ tenant: { id, rank: 2 as const } });
  const owned = { ...components[0], id: 'owned', organization_id: 'b', is_public: false, name_en: 'Owned' };
  const list = vi.spyOn(api, 'component_health_registry_list_v1').mockResolvedValue({
    components: [{ ...components[0], is_public: false }, owned],
  });
  const view = (identity: IdentityProviderMockValue) => (
    <IdentityProvider mockValue={identity}>
      <ComponentHealthModule />
    </IdentityProvider>
  );
  const { rerender } = renderWithProviders(view({ ...operator, scope: tenant('a') }));
  await screen.findByText('API');
  expect(screen.queryByText('Owned')).toBeNull();
  click('Add incident');
  rerender(view({ ...operator, scope: tenant('b') }));
  await screen.findByText('Owned');
  expect(screen.queryByRole('dialog')).toBeNull();
  const user = { id: 'staff', organization_id: 'b', access_scope_type: 'tenant' as const };
  const ownScope = { ...operator, scope: tenant('b'), user };
  rerender(view(ownScope));
  await screen.findByText('Owned');
  expect(screen.queryByText('API')).toBeNull();
  click('Add incident');
  const supportSession = {
    id: 'visit',
    organization_id: 'b',
    organization_name: 'Org',
    expires_at: '2090-01-01T00:00Z',
    allow_changes: true,
  };
  rerender(view({ ...ownScope, supportSession }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByText('Owned')).toBeNull();
  expect(screen.getByText(/need observability access/)).toBeInTheDocument();
  rerender(view({ ...operator, capabilities: ['system.write'] }));
  expect(screen.getByText(/need observability access/)).toBeInTheDocument();
  expect(list).toHaveBeenCalledTimes(3);
});

it('keeps global components read-only for tenant writers and binds new rows to their organization', async () => {
  vi.spyOn(api, 'component_health_registry_list_v1').mockResolvedValue({ components });
  const save = vi
    .spyOn(api, 'component_health_registry_upsert_v1')
    .mockResolvedValue({ ok: true, id: 'new' });
  renderWithProviders(<ComponentHealthModule />, {
    identity: {
      ...operator,
      scope: { tenant: { id: 'own', rank: 2 } },
      user: { access_scope_type: 'tenant', organization_id: 'own' },
    },
  });
  await screen.findByText('API');
  expect(screen.queryByText('Edit component')).toBeNull();
  click('Add component');
  expect(screen.queryByRole('checkbox')).toBeNull();
  fill('Component key', 'api');
  titles();
  click('Save');
  await waitFor(() =>
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ organization_id: 'own', is_public: false })),
  );
});
