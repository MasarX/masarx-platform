// Each settings request control is named by its visible label in English and Arabic (#1730).
import { screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { renderWithProviders } from '@/test/render';
import en from '@/lib/seed-raw/i18n/areas/en/shell';
import ar from '@/lib/seed-raw/i18n/areas/ar/shell';
import { SettingsChangeForm } from './SettingsChangeForm';

describe.each([
  ['en', en.shell.settingsForm],
  ['ar', ar.shell.settingsForm],
] as const)('settings request form in %s', (locale, copy) => {
  it('names each control with its visible label', () => {
    renderWithProviders(
      <SettingsChangeForm
        category="notifications"
        allowedScopes={['tenant']}
        onClose={vi.fn()}
        onSubmit={vi.fn()}
        onApply={vi.fn()}
      />,
      { locale, capabilities: ['all'] },
    );

    expect(screen.getByRole('combobox', { name: copy.scope })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: copy.proposedSettings })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: copy.reason })).toBeInTheDocument();
  });
});
