// UI and domain events: named events, people, problems, and an empty page that explains itself.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import * as api from '@/lib/api';
import * as hooks from '../_hooks';
import { englishT } from '@/lib/i18n';
import { renderWithProviders } from '@/test/render';
import { eventName, resourceName } from '../_names';
import { isFailedEvent } from '../_event-status';
import { DomainEventsModule } from '../domain-events';
import { UiEventsModule } from '../ui-events';

describe('event names', () => {
  it('composes known names and reads unknown codes as words', () => {
    expect(eventName('route_run.assigned', englishT, 'en')).toBe('Route run assigned');
    expect(eventName('shipment.validation_failed', englishT, 'en')).toBe('Shipment failed its checks');
    expect(eventName('fleet.driver_created', englishT, 'en')).toBe('Fleet driver created');
    expect(eventName('fleet.driver_created', englishT, 'ar')).toBe('Other event');
    expect(resourceName('branches', englishT, 'en')).toBe('Branch');
  });

  it('marks only events that say they failed', () => {
    expect(isFailedEvent({ status: 'failed' })).toBe(true);
    expect(isFailedEvent({ status: 'completed', error_reason: 'no address' })).toBe(true);
    expect(isFailedEvent({ event_type: 'shipment.validation_failed' })).toBe(true);
    expect(isFailedEvent({ event_type: 'shipment.created', status: 'pending' })).toBe(false);
  });
});

describe('event screens', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ['en', /When someone opens a page, runs a command or submits a form/],
    ['ar', /عندما يفتح شخص صفحة أو ينفّذ أمرًا/],
  ] as const)('tells what the empty UI events page would show (%s)', async (locale, text) => {
    vi.spyOn(api, 'listUiEventLog').mockResolvedValue([]);
    renderWithProviders(<UiEventsModule />, { locale, capabilities: ['observability.read'] });
    expect(await screen.findByText(text)).toBeInTheDocument();
  });

  it('names the person and lists what they did just before', async () => {
    vi.spyOn(hooks, 'useInsightsSearch').mockReturnValue({ range: 'all' });
    renderWithProviders(<UiEventsModule />, { capabilities: ['all'] });
    const command = await screen.findByText('route_runs.assign');
    await waitFor(() => expect(screen.getAllByText('Rashed Al-Otaibi').length).toBeGreaterThan(0));
    fireEvent.click(command);
    const body = await screen.findByTestId('ui-events-drawer-body');
    expect(body).toHaveTextContent('Activity: Ran a command');
    const earlier = within(body).getAllByRole('listitem');
    expect(earlier[0]).toHaveTextContent('Submitted a form');
    expect(earlier).toHaveLength(3);
  });

  it('shows the status and error of a failed domain event', async () => {
    vi.spyOn(api, 'ui_list_resource_v1').mockResolvedValue({
      rows: [
        {
          id: 'evt_1',
          created_at: new Date().toISOString(),
          event_type: 'shipment.created',
          resource_type: 'shipment',
          resource_id: 'shp_1',
          status: 'failed',
          error_reason: 'address missing',
          payload: { api_key: ['test', 'value'].join('-'), reference: 'REF-1' },
        },
      ],
      total: 1,
    } as never);
    renderWithProviders(<DomainEventsModule />, { capabilities: ['observability.read'] });
    const row = (await screen.findByText('shp_1')).closest('tr')!;
    expect(row.className).toContain('is-risk');
    expect(within(row).getByText('Failed')).toBeInTheDocument();
    fireEvent.click(screen.getByText('shp_1'));
    const body = await screen.findByTestId('domain-events-drawer-body');
    expect(body).toHaveTextContent('Error: address missing');
    expect(body).toHaveTextContent('REF-1');
    expect(body).not.toHaveTextContent('test-value');
  });
});
