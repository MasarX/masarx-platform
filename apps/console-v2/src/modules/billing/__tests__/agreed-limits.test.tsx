import { beforeEach, expect, it, vi } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import * as billing from '@/lib/data-source/saas-billing';
import { PlansModule } from '../plans';
import { SAAS_BILLING_KEY } from '../shared';

beforeEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

async function openEditor(locale: 'en' | 'ar' = 'en', duplicate = false) {
  const user = userEvent.setup();
  const detail = await billing.saas_admin_organization_v1('org-demo');
  const day = { metric_key: 'drivers.active', period: 'day' as const, max: 7 };
  vi.spyOn(billing, 'saas_admin_organization_v1').mockResolvedValue({
    ...detail,
    // A usage summary can show a different period from the one being edited.
    usage: detail.usage.map((item) => ({ ...item, agreed_limit: true, limit: 99 })),
    agreed_limits: {
      version_id: 'policy-1',
      rows: [
        day,
        { ...day, period: 'month', max: 50 },
        { ...day, period: 'year', max: 600 },
        ...(duplicate ? [{ ...day, max: 2 }] : []),
      ],
    },
  });
  const save = vi.spyOn(billing, 'saas_save_agreed_limits_v1').mockResolvedValue({});
  const { queryClient } = renderWithProviders(<PlansModule />, {
    locale,
    identity: {
      capabilities: ['saas_plans.read', 'saas_plans.write'],
      user: { access_scope_type: 'platform' },
    },
  });
  await user.click(await screen.findByText('Demo Logistics'));
  const submit = await screen.findByRole('button', { name: locale === 'en' ? 'Save limits' : 'حفظ الحدود' });
  const form = within(submit.closest('form')!);
  const drivers = within(form.getByRole('group', { name: locale === 'en' ? 'Drivers' : 'السائقون' }));
  return { user, drivers, submit, form, save, queryClient, detail };
}

it('shows stored periods, ignores the usage limit and sends only the changed cap with the original version', async () => {
  const { user, drivers, submit, form, save } = await openEditor();
  const daily = drivers.getByLabelText('Daily');
  expect(daily).toHaveValue(7);
  expect(drivers.getByLabelText('Monthly')).toHaveValue(50);
  expect(drivers.getByLabelText('Yearly')).toHaveValue(600);
  await user.type(form.getByLabelText('Reason'), 'Contract');
  expect(submit).toBeDisabled();
  await user.clear(daily);
  await user.type(daily, '0');
  await user.click(submit);
  await waitFor(() =>
    expect(save).toHaveBeenCalledWith(
      'org-demo',
      {
        version_id: 'policy-1',
        changes: [{ metric_key: 'drivers.active', period: 'day', max: 0 }],
      },
      'Contract',
    ),
  );
});

it('clears only the selected yearly override in Arabic', async () => {
  const { user, drivers, submit, form, save } = await openEditor('ar');
  await user.clear(drivers.getByLabelText('سنوية'));
  expect(submit).toBeDisabled();
  await user.type(form.getByLabelText('السبب'), 'تحديث العقد');
  await user.click(submit);
  await waitFor(() =>
    expect(save).toHaveBeenCalledWith(
      'org-demo',
      {
        version_id: 'policy-1',
        changes: [{ metric_key: 'drivers.active', period: 'year', max: null }],
      },
      'تحديث العقد',
    ),
  );
});

it('blocks duplicate active rows and invalid numbers while allowing another period to be edited', async () => {
  const { user, drivers, submit, form, save } = await openEditor('en', true);
  expect(drivers.getByLabelText('Daily')).toBeDisabled();
  const month = drivers.getByLabelText('Monthly');
  await user.clear(month);
  await user.type(month, '-2');
  await user.type(form.getByLabelText('Reason'), 'Change');
  await user.click(submit);
  expect(save).not.toHaveBeenCalled();
  await user.clear(month);
  await user.type(month, '2');
  await user.click(submit);
  await waitFor(() =>
    expect(save).toHaveBeenCalledWith(
      'org-demo',
      {
        version_id: 'policy-1',
        changes: [{ metric_key: 'drivers.active', period: 'month', max: 2 }],
      },
      'Change',
    ),
  );
});

it('keeps a dirty draft attached to the policy it came from across background refreshes', async () => {
  const { user, drivers, submit, form, save, queryClient, detail } = await openEditor();
  await user.clear(drivers.getByLabelText('Monthly'));
  await user.type(form.getByLabelText('Reason'), 'Change');
  expect(submit).toBeEnabled();
  act(() => {
    queryClient.setQueryData([...SAAS_BILLING_KEY, 'organization', 'org-demo'], {
      ...detail,
      agreed_limits: { version_id: 'policy-2', rows: [] },
    });
  });
  await form.findByText(/Limits changed/);
  expect(submit).toBeDisabled();
  await user.click(submit);
  expect(save).not.toHaveBeenCalled();
});

it('refuses to infer a period from usage on an older server', async () => {
  const { queryClient, detail, save } = await openEditor();
  act(() => {
    queryClient.setQueryData([...SAAS_BILLING_KEY, 'organization', 'org-demo'], {
      ...detail,
      agreed_limits: null,
    });
  });
  await screen.findByText(/Limits are unavailable/);
  expect(screen.queryByRole('button', { name: 'Save limits' })).not.toBeInTheDocument();
  expect(save).not.toHaveBeenCalled();
});

it('keeps the draft open but prevents a second submission after a server conflict', async () => {
  const { user, drivers, submit, form, save } = await openEditor();
  save.mockRejectedValueOnce(new Error('saas_agreed_limits_stale'));
  await user.clear(drivers.getByLabelText('Daily'));
  await user.type(form.getByLabelText('Reason'), 'Review');
  await user.click(submit);
  await form.findByText(/Limits changed/);
  expect(submit).toBeDisabled();
  expect(save).toHaveBeenCalledTimes(1);
});
