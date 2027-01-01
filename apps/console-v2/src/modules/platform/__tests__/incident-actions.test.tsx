import { afterEach, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { AlertsModule } from '../alerts';
import * as api from '@/lib/api';
import { setRole } from '@/lib/data-source';
import { getSupabaseClient } from '@/lib/supabase';
import en from '@/lib/seed-raw/i18n/areas/en/platform-alerts';
import ar from '@/lib/seed-raw/i18n/areas/ar/platform-alerts';

vi.mock('@/lib/supabase', () => ({ getSupabaseClient: vi.fn(() => null), rpc: vi.fn() }));
vi.mock('@/lib/seed-loader', async () => ({
  // @ts-expect-error The seed namespace has no declaration file.
  seed: await import('@/lib/seed-raw/seed.js'),
  SEED_MODE_ENABLED: true,
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(getSupabaseClient).mockReturnValue(null);
});

it('sends only the command to the API and rejects mismatched live results', async () => {
  const command = {
    p_action: 'note',
    p_request_id: crypto.randomUUID(),
    p_incident_id: crypto.randomUUID(),
    p_summary: 'Checking',
  } as const;
  const rpc = vi
    .fn()
    .mockResolvedValueOnce({ data: crypto.randomUUID(), error: null })
    .mockResolvedValueOnce({ data: command.p_incident_id, error: null });
  const schema = vi.fn(() => ({ rpc }));
  vi.mocked(getSupabaseClient).mockReturnValue({ schema } as unknown as ReturnType<typeof getSupabaseClient>);
  await expect(api.record_incident_v1(command)).rejects.toThrow('Invalid incident result');
  await expect(api.record_incident_v1(command)).resolves.toBe(command.p_incident_id);
  expect(schema).toHaveBeenCalledWith('api');
  expect(rpc).toHaveBeenCalledWith('record_incident_v1', command);
});

async function openAlert(pattern = /API ingress error rate exceeded/) {
  const alerts = await screen.findByTestId('alerts-global-ops-alerts');
  fireEvent.click(within(alerts).getByText(pattern));
  await screen.findByTestId('alerts-alert-drawer');
}

it('keeps readers out of the write flow', async () => {
  setRole('ops_admin');
  renderWithProviders(<AlertsModule />, { capabilities: ['alerts.read'], locale: 'en' });
  await openAlert();
  expect(screen.queryByText(en.platformAlerts.alertOperations.workflow.open)).toBeNull();
});

it.each([
  ['en', en],
  ['ar', ar],
] as const)('records and reads back an incident in %s', async (locale, catalog) => {
  setRole('ops_admin');
  const ops = catalog.platformAlerts.alertOperations;
  const labels = ops.workflow;
  const write = vi.spyOn(api, 'record_incident_v1');
  renderWithProviders(<AlertsModule />, { locale, capabilities: ['alerts.read', 'alerts.write'] });
  const button = (name: string) => screen.getByRole('button', { name });
  const input = (name: string, value: string) =>
    fireEvent.change(screen.getByLabelText(name), { target: { value } });
  await openAlert(locale === 'ar' ? /Route solver exceeded/ : undefined);
  fireEvent.click(button(labels.open));
  const heading = await screen.findByRole('heading', { name: /INC-incident_/ });
  expect(heading).toHaveFocus();
  expect(document.documentElement.dir).toBe(locale === 'ar' ? 'rtl' : 'ltr');
  const details = within(heading.parentElement!);
  const timeline = within(details.getByRole('list'));
  expect(
    details.getByText(locale === 'ar' ? 'ops_alr_2026_apr_26_004' : 'ops_alr_2026_apr_26_001'),
  ).toBeVisible();
  const linkedId = locale === 'ar' ? 'ops_alr_2026_apr_26_003' : 'ops_alr_2026_apr_26_002';
  input(labels.choose, linkedId);
  fireEvent.click(button(labels.link));
  expect(await details.findByText(linkedId)).toBeVisible();
  expect(button(labels.note)).toBeDisabled();
  input(labels.update, 'Support notified');
  write.mockRejectedValueOnce(new Error('private failure'));
  fireEvent.click(button(labels.note));
  expect(await screen.findByText(labels.failed)).toBeVisible();
  expect(screen.queryByText('private failure')).toBeNull();
  fireEvent.click(button(labels.note));
  expect(await timeline.findByText('Support notified')).toBeVisible();
  expect(write.mock.calls[2][0]).toEqual(write.mock.calls[3][0]);
  for (const [action, note] of [
    [labels.investigating, 'Tracing'],
    [labels.mitigated, 'Rollback'],
    [labels.resolved, 'Healthy'],
  ]) {
    input(action === labels.resolved ? labels.resolution : labels.update, note);
    fireEvent.click(button(action));
    expect(await timeline.findByText(note)).toBeVisible();
  }
  input(labels.summary, 'Service restored');
  input(labels.cause, 'Bad route');
  input(labels.action, 'Check routes');
  expect(button(labels.published)).toBeDisabled();
  fireEvent.click(button(labels.draft));
  await waitFor(() => expect(button(labels.published)).toBeEnabled());
  expect(details.getAllByRole('definition').map((node) => node.textContent)).toEqual([
    'Service restored',
    'Bad route',
    'Check routes',
  ]);
  fireEvent.click(button(labels.published));
  expect(await timeline.findByText(ops.values.published)).toBeVisible();
  expect(screen.queryByRole('button', { name: labels.draft })).toBeNull();
  expect(details.getByText('Bad route')).toBeVisible();
  expect(details.getByText('Check routes')).toBeVisible();
});
