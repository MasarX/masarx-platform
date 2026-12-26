// Making and dropping an organization's own workflow, and the list of business actions.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as toast from '@/components/toastStore';
import * as source from '@/lib/data-source';
import type { WorkflowStageBinding } from '@/lib/data-source/workflow-gaps';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import { BusinessActions } from './business-actions';
import { OwnVersions } from './own-versions';

vi.mock('@/lib/data-source', async (load) => ({
  ...(await load<typeof import('@/lib/data-source')>()),
  liveRpc: vi.fn(),
}));

const liveRpc = vi.mocked(source.liveRpc);
const ORG = '3f0c1a2b-0000-4000-8000-00000000000a';
const scope = { scope: { tenant: { id: ORG, label: 'Example Org', rank: 2 as const } } };
const row = (own: boolean, overridden = own): WorkflowStageBinding => ({
  binding_key: 'tenant_signup',
  stage_key: 'review_requested',
  requested_scope_type: 'tenant',
  resolved_scope_type: overridden ? 'tenant' : 'global',
  is_overridden_at_requested_scope: overridden,
  stage_value: { enabled: true },
  workflow_template_id: 'tpl-1',
  workflow_template_name: 'route_plan_apply_v1',
  workflow_template_scope_type: own ? 'tenant' : 'global',
});

/** Answers each read with the next list, and each write with `write`. */
function serve(lists: WorkflowStageBinding[][], write: unknown = { ok: true }) {
  const queue = [...lists];
  liveRpc.mockImplementation((async (name: string) => {
    if (name === 'ui_list_workflow_bindings_v1') {
      return { data: { items: queue.length > 1 ? queue.shift() : queue[0] } };
    }
    if (name === 'ui_list_workflow_events_v1') {
      return {
        data: [
          {
            binding_key: 'tenant_signup',
            configurability_status: 'workflow_configurable',
            registered_stage_count: 1,
          },
          {
            binding_key: 'geocoding_enrichment',
            configurability_status: 'policy_only',
            registered_stage_count: 0,
          },
        ],
      };
    }
    if (write instanceof Error) throw write;
    return { data: write };
  }) as never);
}

const writes = () => liveRpc.mock.calls.filter(([name]) => name.includes('override'));
const NAME = 'New organization signs up: review requested';

async function openRow(capabilities = ['all'], locale?: 'ar') {
  renderWithProviders(<OwnVersions onOpenTemplate={vi.fn()} />, {
    identity: { capabilities, ...scope } as never,
    locale,
  });
  await userEvent.click(await screen.findByText(NAME));
  return screen.findByRole('dialog');
}

beforeEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  liveRpc.mockReset();
});

describe('OwnVersions', () => {
  it('makes an own copy for the organization and confirms it from the saved list', async () => {
    serve([[row(false)], [row(true)]]);
    const push = vi.spyOn(toast, 'pushToast');
    const panel = await openRow();
    await userEvent.click(within(panel).getByRole('button', { name: 'Make your own' }));
    const dialog = await screen.findByRole('dialog', { name: /Make your own workflow here/ });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Make your own' }));
    await vi.waitFor(() => expect(push).toHaveBeenCalledWith('You now have your own workflow here', 'good'));
    expect(writes()).toEqual([
      [
        'ui_workflow_binding_clone_override_v1',
        {
          p_binding_key: 'tenant_signup',
          p_stage_key: 'review_requested',
          p_scope_type: 'tenant',
          p_scope_id: ORG,
        },
      ],
    ]);
    expect((await screen.findAllByText('Your own')).length).toBeGreaterThan(0);
  });

  it('goes back to the default, which keeps a setting at this level', async () => {
    serve([[row(true)], [row(false, true)]]);
    const push = vi.spyOn(toast, 'pushToast');
    const panel = await openRow();
    await userEvent.click(within(panel).getByRole('button', { name: 'Use the default' }));
    const dialog = await screen.findByRole('dialog', { name: /Go back to the default/ });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Use the default' }));
    await vi.waitFor(() => expect(push).toHaveBeenCalledWith('The default workflow is back', 'good'));
    expect(writes()[0]?.[0]).toBe('ui_workflow_binding_reset_override_v1');
  });

  it.each([
    ['an answer that is not ok', { ok: false, error: { code: 'binding_not_found' } }],
    ['an error', new Error('permission denied for function')],
  ])('keeps the question open on %s and hides the server text', async (_name, write) => {
    serve([[row(false)]], write);
    const push = vi.spyOn(toast, 'pushToast');
    const panel = await openRow();
    await userEvent.click(within(panel).getByRole('button', { name: 'Make your own' }));
    const dialog = await screen.findByRole('dialog', { name: /Make your own workflow here/ });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Make your own' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('could not be made');
    expect(screen.queryByText(/binding_not_found|permission denied/)).not.toBeInTheDocument();
    expect(push).not.toHaveBeenCalled();
  });

  it('does not claim success when the list still shows the old workflow', async () => {
    serve([[row(false)]]);
    const push = vi.spyOn(toast, 'pushToast');
    const panel = await openRow();
    await userEvent.click(within(panel).getByRole('button', { name: 'Make your own' }));
    const dialog = await screen.findByRole('dialog', { name: /Make your own workflow here/ });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Make your own' }));
    await vi.waitFor(() =>
      expect(push).toHaveBeenCalledWith(expect.stringContaining('does not show it yet'), 'warn'),
    );
  });

  it('locks the change without permission', async () => {
    serve([[row(false)]]);
    const panel = await openRow(['workflows.read']);
    const button = within(panel).queryByRole('button', { name: /Make your own/ });
    if (button) await userEvent.click(button);
    expect(screen.queryByRole('dialog', { name: /Make your own workflow here/ })).not.toBeInTheDocument();
    expect(writes()).toEqual([]);
  });

  it('reads in Arabic', async () => {
    serve([[row(false)]]);
    renderWithProviders(<OwnVersions onOpenTemplate={vi.fn()} />, {
      identity: { capabilities: ['all'], ...scope } as never,
      locale: 'ar',
    });
    const section = await screen.findByTestId('workflow-own-versions');
    expect(findUntranslated(section, ['Example Org'])).toEqual([]);
  });
});

describe('BusinessActions', () => {
  it('lists what can start a workflow and the steps behind it', async () => {
    serve([[row(false)]]);
    renderWithProviders(<BusinessActions />, { identity: { capabilities: ['all'], ...scope } as never });
    expect(await screen.findByText('Set by a rule')).toBeInTheDocument();
    await userEvent.click(screen.getByText('New organization signs up'));
    const panel = await screen.findByRole('dialog');
    expect(await within(panel).findByText('Apply a route plan')).toBeInTheDocument();
  });

  it('reads in Arabic', async () => {
    serve([[row(false)]]);
    renderWithProviders(<BusinessActions />, { locale: 'ar', capabilities: ['all'] });
    expect(findUntranslated(await screen.findByTestId('workflow-business-actions'))).toEqual([]);
  });

  it('asks to remove every choice of this organization', async () => {
    serve([[row(true)]], { outcome: 'requested' });
    renderWithProviders(<OwnVersions onOpenTemplate={vi.fn()} />, {
      identity: { capabilities: ['workflows.write', 'system.write'], ...scope },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Remove all own choices here' }));
    await userEvent.type(await screen.findByLabelText('Reason'), 'Start again');
    await userEvent.click(screen.getByRole('button', { name: 'Send for approval' }));
    await vi.waitFor(() =>
      expect(liveRpc).toHaveBeenCalledWith('remove_settings_override_v1', {
        p_args: {
          category: 'workflow_binding_policy',
          scope_type: 'tenant',
          scope_id: ORG,
          reason: 'Start again',
        },
      }),
    );
  });
});
