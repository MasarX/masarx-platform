// customer-migration.arabic.test.tsx: the customer migration page renders its own copy in Arabic (issue #302).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import { CustomerMigrationModule } from '@/modules/integrations/customer-migration';
import * as api from '@/lib/api';
import {
  logistics_migration_profiles,
  logistics_migration_requests,
  logistics_migration_sources,
} from '@/lib/seed-raw/customer-migration';
import { englishT } from '@/lib/i18n';
import ar from '@/lib/seed-raw/i18n/areas/ar/integrations-customer-migration';

function lookup(catalog: unknown, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], catalog);
}

describe('CustomerMigrationModule in Arabic', () => {
  beforeEach(() => {
    window.history.pushState(null, '', '/integrations/customer-migration');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders the page copy in Arabic', async () => {
    renderWithProviders(<CustomerMigrationModule />, { locale: 'ar', capabilities: ['all'] });

    const [title] = await screen.findAllByText(
      ar.integrationsCustomerMigration.customerMigrationModule.titleAccent,
    );
    expect(findUntranslated(title)).toEqual([]);
  });

  it('renders every step before the check in Arabic', async () => {
    const user = userEvent.setup();
    const copy = ar.integrationsCustomerMigration.guided;
    const seed: Record<string, unknown[]> = {
      logistics_migration_sources,
      logistics_migration_profiles,
      logistics_migration_requests,
    };
    vi.spyOn(api, 'ui_list_resource_v1').mockImplementation(async (resource: string) => {
      const rows = seed[resource] ?? [];
      return { rows, total: rows.length } as never;
    });
    const { container } = renderWithProviders(<CustomerMigrationModule />, {
      locale: 'ar',
      capabilities: ['all'],
    });

    const next = await screen.findByRole('button', { name: copy.nextMatch });
    await waitFor(() => expect(next).toBeEnabled());
    expect(findUntranslated(container, ['Example Legacy CRM', 'Clients and customers', 'MasarX'])).toEqual(
      [],
    );
    await user.click(next);
    expect(await screen.findByRole('heading', { name: copy.stepMatch })).toHaveFocus();
    await user.click(screen.getByRole('button', { name: copy.nextCheck }));
    await user.click(screen.getByRole('button', { name: copy.runCheck }));
    expect(screen.getByRole('alert')).toHaveTextContent(
      ar.integrationsCustomerMigration.customerMigrationModule.enterAnExternalBatch,
    );
    expect(findUntranslated(container, ['JSON', 'example-batch-001'])).toEqual([]);
    await user.click(screen.getByRole('button', { name: new RegExp(`^${copy.pastMoves}`) }));
    expect(await screen.findByText(copy.modeWord.dry_run)).toBeInTheDocument();
    expect(screen.getByText(copy.statusWord.validated)).toBeInTheDocument();
  });

  it('shows the denied state in Arabic', async () => {
    renderWithProviders(<CustomerMigrationModule />, { locale: 'ar', capabilities: [] });
    expect(
      await screen.findByText(
        ar.integrationsCustomerMigration.customerMigrationModule.customerMigrationIsNot,
      ),
    ).toBeInTheDocument();
  });

  it('keeps the English copy and reads Arabic from the catalog', () => {
    expect(englishT('integrationsCustomerMigration.customerMigrationModule.titlePlain')).toBe('migration');
    expect(englishT('integrationsCustomerMigration.customerMigrationModule.saveConfig')).toBe('Save config');
    expect(lookup(ar, 'integrationsCustomerMigration.customerMigrationModule.titleAccent')).toMatch(
      /[\u0600-\u06FF]/,
    );
  });
});
