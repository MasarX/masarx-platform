// The setting change form: real controls and the code edit one value, and nothing the
// controls do not show is lost on the way.
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import { SettingChangeForm, requestableLevels } from '@/modules/platform/setting-change-form';
import { SettingValue } from '@/modules/platform/setting-value';

const value = {
  auto_dispatch: false,
  late_threshold_min: 15,
  allowed_actions: ['retry', 'hold_at_branch'],
  match: { require_unique: true, rules: [{ id: 'a' }] },
  note: null,
};

function setup(overrides: Partial<Parameters<typeof SettingChangeForm>[0]> = {}, locale: 'en' | 'ar' = 'en') {
  const onSubmit = vi.fn().mockResolvedValue({
    diff: { from: 'current', to: { ...value, auto_dispatch: true } },
    blast_radius: 'tenant · 7b34a9fc-9ef1-4602-a4cf-9b10f64c25df',
    approval_required: true,
    settings_resolution_id: 'srlv_1',
    dry_run: true,
    justification: null,
  });
  renderWithProviders(
    <SettingChangeForm
      category="dispatch_policy"
      levels={['global', 'tenant']}
      defaultLevel="tenant"
      initialValue={value}
      onClose={() => {}}
      onSubmit={onSubmit}
      {...overrides}
    />,
    { locale, capabilities: ['settings.write'] },
  );
  return onSubmit;
}

describe('SettingChangeForm', () => {
  it('sends the edited controls together with every value it left alone', async () => {
    const onSubmit = setup();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Dispatch automatically' }));
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Late after (minutes)' }), {
      target: { value: '20' },
    });
    fireEvent.change(screen.getByRole('textbox', { name: 'Allowed actions' }), {
      target: { value: 'retry, cancel' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Submit request' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    const args = onSubmit.mock.calls[0]![0] as { value: string; scopeType: string; dryRun: boolean };
    expect(args).toMatchObject({ scopeType: 'tenant', dryRun: false });
    expect(JSON.parse(args.value)).toEqual({
      ...value,
      auto_dispatch: true,
      late_threshold_min: 20,
      allowed_actions: ['retry', 'cancel'],
    });
  });

  it('does not send an emptied number', () => {
    setup();
    const number = screen.getByRole('spinbutton', { name: 'Late after (minutes)' });
    fireEvent.change(number, { target: { value: '' } });
    expect(screen.getByText('Enter a number.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Submit request' })).toBeDisabled();
    fireEvent.change(number, { target: { value: '5' } });
    expect(screen.getByRole('button', { name: 'Submit request' })).toBeEnabled();
  });

  it('follows an edit made in the code', () => {
    setup();
    fireEvent.change(screen.getByLabelText('Proposed settings'), {
      target: { value: JSON.stringify({ ...value, late_threshold_min: 42 }) },
    });
    expect(screen.getByRole('spinbutton', { name: 'Late after (minutes)' })).toHaveValue(42);
  });

  it('previews only what changes, without the raw id', async () => {
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Preview impact' }));
    const preview = await screen.findByTestId('setting-impact-preview');
    const changes = within(preview).getByTestId('setting-change-list');
    expect(changes).toHaveTextContent('Dispatch automatically');
    expect(changes).not.toHaveTextContent('Late after');
    expect(preview).toHaveTextContent('Approval needed');
    expect(preview).toHaveTextContent('Estimated impact - Tenant');
    expect(preview).not.toHaveTextContent('7b34a9fc');
  });

  it('keeps the write permission on both buttons', () => {
    renderWithProviders(
      <SettingChangeForm
        category="x"
        levels={['tenant']}
        initialValue={1}
        onClose={() => {}}
        onSubmit={vi.fn()}
      />,
      { capabilities: ['settings.read'] },
    );
    expect(screen.getByRole('button', { name: /Preview impact/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Submit request/ })).toBeDisabled();
  });

  it('shows no control for a value hidden from this person', () => {
    setup({ initialValue: undefined });
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.getByLabelText('Proposed settings')).toBeVisible();
  });

  it('is fully Arabic', () => {
    setup({}, 'ar');
    expect(screen.getByRole('checkbox', { name: 'توزيع تلقائي' })).toBeInTheDocument();
    expect(findUntranslated(screen.getByTestId('change-request-form'), ['Exampleparcel KSA'])).toEqual([]);
  });
});

describe('SettingValue', () => {
  it('reads as plain rows, with the code closed', () => {
    renderWithProviders(
      <SettingValue value={{ allowed_actions: ['hold_at_branch'], auto_dispatch: false, note: null }} />,
      {
        locale: 'en',
      },
    );
    const rows = screen.getByTestId('setting-value');
    expect(rows).toHaveTextContent('Hold at branch');
    expect(rows).toHaveTextContent('Dispatch automaticallyNo');
    expect(rows).toHaveTextContent('NoteNot set');
    expect(rows).not.toHaveTextContent('hold_at_branch');
    expect(screen.getByTestId('resolved-value-json')).not.toBeVisible();
  });
});

describe('requestableLevels', () => {
  const ids: Record<string, string> = { global: 'global', tenant: 'org_example' };
  const idOf = (level: string) => ids[level] ?? '';

  it('leaves out a level with no item, because its request would go to global', () => {
    expect(requestableLevels(['global', 'tenant', 'client'], idOf, true)).toEqual(['global', 'tenant']);
  });

  it('keeps global and resource for the platform team only', () => {
    expect(requestableLevels(['global', 'tenant', 'resource'], () => 'x', false)).toEqual(['tenant']);
  });
});
