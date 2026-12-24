// intake-shared.test.tsx: the tab strip and step bar that every intake screen uses.
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import { CAP } from '@/lib/capabilities';
import ar from '@/lib/seed-raw/i18n/areas/ar/integrations-intake-screens';
import { ExternalIntakeWorkspaceToolbar } from '../ExternalIntakeWorkspaceToolbar';
import { IntakeTabs } from '../IntakeTabs';
import { resetSavedDefaultColumns } from '../_reset-saved-columns';

function Tabs() {
  const [active, setActive] = useState<'a' | 'b'>('a');
  return (
    <IntakeTabs
      idPrefix="demo"
      label="Demo"
      tabs={[
        { id: 'a', label: 'First', count: 1200 },
        { id: 'b', label: 'Second' },
      ]}
      active={active}
      onSelect={setActive}
    />
  );
}

function stubPhone() {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(max-width: 720px)',
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.removeItem('console-v2.locale');
});

describe('IntakeTabs', () => {
  it('shows counts and moves with the arrow keys', () => {
    renderWithProviders(<Tabs />, { locale: 'en' });
    const first = screen.getByRole('tab', { name: 'First 1,200' });
    expect(first).toHaveAttribute('tabindex', '0');
    fireEvent.keyDown(first, { key: 'ArrowRight' });
    const second = screen.getByRole('tab', { name: 'Second' });
    expect(second).toHaveFocus();
    expect(second).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(second, { key: 'Home' });
    expect(first).toHaveFocus();
  });

  it('moves forward with the left arrow in Arabic', () => {
    renderWithProviders(<Tabs />, { locale: 'ar' });
    fireEvent.keyDown(screen.getAllByRole('tab')[0]!, { key: 'ArrowLeft' });
    expect(screen.getAllByRole('tab')[1]).toHaveAttribute('aria-selected', 'true');
  });
});

describe('ExternalIntakeWorkspaceToolbar on a phone', () => {
  it('becomes one step picker that keeps the permission checks', () => {
    stubPhone();
    renderWithProviders(<ExternalIntakeWorkspaceToolbar activePath="/integrations/intake" />, {
      locale: 'en',
      capabilities: [CAP.WEBHOOKS_READ],
    });
    const picker = screen.getByRole('combobox', { name: 'Intake step' });
    expect(picker).toHaveValue('/integrations/intake');
    expect(within(picker).getByRole('option', { name: 'Sources & tokens' })).toBeEnabled();
    expect(within(picker).getByRole('option', { name: 'Provider credentials' })).toBeDisabled();
  });

  it('reads in Arabic', () => {
    stubPhone();
    const { container } = renderWithProviders(
      <ExternalIntakeWorkspaceToolbar activePath="/integrations/intake" />,
      { locale: 'ar', capabilities: ['all'] },
    );
    expect(screen.getByRole('combobox', { name: ar.intakeScreens.stepPicker })).toBeInTheDocument();
    expect(findUntranslated(container, ['Webhook'])).toEqual([]);
  });
});

describe('resetSavedDefaultColumns', () => {
  it('forgets the default view columns once and keeps saved views', () => {
    const key = 'demo-v2.view.demo_table';
    const cols = { id: { hidden: false } };
    localStorage.setItem(key, JSON.stringify({ views: { default: { sort: 'id', cols }, mine: { cols } } }));
    resetSavedDefaultColumns('demo_table', '1');
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({
      views: { default: { sort: 'id' }, mine: { cols } },
    });

    localStorage.setItem(key, JSON.stringify({ views: { default: { cols } } }));
    resetSavedDefaultColumns('demo_table', '1');
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ views: { default: { cols } } });
  });
});
