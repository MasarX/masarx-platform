// event-rules.test.tsx: which workflow a recorded event starts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import * as apiMod from '@/lib/api';
import { readEventRules, setEventRule } from '@/lib/event-rule-policy';
import { EventRules } from '@/modules/insights/_event-rules';

const READ = ['settings.read', 'workflows.read', 'observability.read'];
const WRITE = [...READ, 'settings.write'];
let stored: Record<string, unknown>;
let own: boolean;
let apply: ReturnType<typeof mockApi>;

function mockApi() {
  vi.spyOn(apiMod, 'resolveSettings').mockImplementation(
    async () =>
      ({
        value: structuredClone(stored),
        resolved_from: own ? 'tenant' : 'global',
        ladder_path: [],
        settings_resolution_id: 'r1',
        override_of: null,
      }) as never,
  );
  vi.spyOn(apiMod, 'ui_list_resource_v1').mockImplementation(async (resource: string) => {
    const rows =
      resource === 'workflow_templates'
        ? [
            { id: 'wf_a', name: 'First', status: 'active' },
            { id: 'wf_b', name: 'Second', status: 'active' },
          ]
        : resource === 'settings_category_registry'
          ? [{ category: 'domain_event_policy', approval_required: false }]
          : [];
    return { rows, total: rows.length } as never;
  });
  return vi.spyOn(apiMod, 'applySettingsValue').mockImplementation(async (_c, _s, value) => {
    stored = value as Record<string, unknown>;
    own = true;
    return { ok: true } as never;
  });
}

beforeEach(() => {
  own = false;
  stored = { events: { 'shipment.created': { workflow_template_id: 'wf_a', context_patch: { a: 1 } } } };
  apply = mockApi();
});
afterEach(() => vi.restoreAllMocks());

const scopeOf = () => apply.mock.calls[0]?.[1] as { tenant?: { id?: string } };

describe('event rules', () => {
  it('changes the workflow and keeps the rest of the rule', async () => {
    const user = userEvent.setup();
    renderWithProviders(<EventRules known={[]} />, { capabilities: WRITE });
    await user.click((await screen.findAllByText('First'))[0]!);
    const form = within(await screen.findByTestId('event-rule-form'));
    await waitFor(() => expect(form.getByLabelText('Starts workflow')).toBeEnabled());
    await user.selectOptions(form.getByLabelText('Starts workflow'), 'wf_b');
    await user.type(form.getByLabelText('Reason for the change'), 'Test reason');
    await user.click(form.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByTestId('event-rule-form')).toBeNull());
    expect(apply.mock.calls[0]?.[0]).toBe('domain_event_policy');
    expect(scopeOf().tenant?.id).toBeTruthy();
    expect(apply.mock.calls[0]?.[2]).toEqual({
      events: { 'shipment.created': { workflow_template_id: 'wf_b', context_patch: { a: 1 } } },
    });
    expect((await screen.findAllByText('Second')).length).toBeGreaterThan(0);
  });

  it('adds a rule, refusing a bad code or a second rule for one event', async () => {
    const user = userEvent.setup();
    renderWithProviders(<EventRules known={['route.published']} />, { capabilities: WRITE });
    await user.click(await screen.findByRole('button', { name: 'Add rule' }));
    const form = within(await screen.findByTestId('event-rule-form'));
    const code = form.getByLabelText(/Event code/);
    const save = form.getByRole('button', { name: 'Save' });
    await waitFor(() => expect(save).toBeEnabled());
    await user.type(code, 'bad code!');
    await user.click(save);
    expect(await form.findByRole('alert')).toHaveTextContent(/small letters/);
    await user.clear(code);
    await user.type(code, 'shipment.created');
    await user.click(save);
    expect(form.getByRole('alert')).toHaveTextContent(/already has a rule/);
    await user.clear(code);
    await user.type(code, 'Route.Published');
    await user.selectOptions(form.getByLabelText('Starts workflow'), 'wf_b');
    await user.type(form.getByLabelText('Reason for the change'), 'Test reason');
    await user.click(save);
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    expect(apply.mock.calls[0]?.[2]).toMatchObject({
      events: { 'shipment.created': {}, 'route.published': { workflow_template_id: 'wf_b' } },
    });
  });

  it('removes a rule only after a confirmation', async () => {
    const user = userEvent.setup();
    renderWithProviders(<EventRules known={[]} />, { capabilities: WRITE });
    await user.click((await screen.findAllByText('First'))[0]!);
    const form = within(await screen.findByTestId('event-rule-form'));
    await user.click(form.getByRole('button', { name: 'Remove rule' }));
    expect(apply).not.toHaveBeenCalled();
    await user.type(form.getByLabelText('Reason for the change'), 'Test reason');
    await user.click(form.getByRole('button', { name: 'Yes, remove' }));
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    expect(apply.mock.calls[0]?.[2]).toEqual({ events: {} });
  });

  it('locks adding without the write permission', async () => {
    renderWithProviders(<EventRules known={[]} />, { capabilities: READ });
    expect(await screen.findByRole('button', { name: /Add rule/ })).toBeDisabled();
  });

  it('is fully Arabic', async () => {
    const { container } = renderWithProviders(<EventRules known={[]} />, {
      capabilities: WRITE,
      locale: 'ar',
    });
    await screen.findAllByText('First');
    expect(findUntranslated(container, ['First', 'shipment.created'])).toEqual([]);
  });

  it('reads the older map without the events wrapper', () => {
    const old = { 'a.b': { workflow_template_id: 'wf_a' } };
    expect(readEventRules(old)).toEqual([{ id: 'a.b', event_type: 'a.b', workflow: 'wf_a' }]);
    expect(setEventRule(old, 'c.d', 'wf_b')).toEqual({
      events: { ...old, 'c.d': { workflow_template_id: 'wf_b' } },
    });
  });
});
