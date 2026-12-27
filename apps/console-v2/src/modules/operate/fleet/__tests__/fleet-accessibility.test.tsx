import { beforeEach, expect, it } from 'vitest';
import { hydrateConsoleLiveMetadata } from '@/lib/api';
import ar from '@/lib/seed-raw/i18n/areas/ar/fleet';
import en from '@/lib/seed-raw/i18n/areas/en/fleet';
import { renderWithProviders } from '@/test/render';
import { DriverApplicationsModule } from '../driver-applications';
import { DriversModule } from '../drivers';
import { VehiclesModule } from '../vehicles';

beforeEach(async () => {
  await hydrateConsoleLiveMetadata();
});

it.each([
  { name: 'Drivers', Screen: DriversModule },
  { name: 'Driver applications', Screen: DriverApplicationsModule },
  { name: 'Vehicles', Screen: VehiclesModule },
])('$name leaves summary columns to the responsive KPI grid', async ({ Screen }) => {
  const { container, findByRole } = renderWithProviders(<Screen />, { capabilities: ['all'] });
  await findByRole('table');
  const strip = container.querySelector<HTMLElement>('.kpi-strip');
  expect(strip?.querySelectorAll('.kpi').length).toBeGreaterThan(1);
  // Inline columns outrank the shared phone rule even when its media query matches.
  expect(strip?.style.gridTemplateColumns).toBe('');
});

it.each(['en', 'ar'] as const)('shows the full application link name in %s', async (locale) => {
  const { findByRole } = renderWithProviders(<DriversModule />, { capabilities: ['all'], locale });
  const label = { en, ar }[locale].fleetDrivers.actions.reviewApplicationsLabel;
  const link = await findByRole('link', { name: label });
  expect(link).toHaveAccessibleName(label);
  expect(link.textContent?.trim()).toBe(label);
  expect(link).toHaveAttribute('href', '/operate/fleet/driver-applications');
});
