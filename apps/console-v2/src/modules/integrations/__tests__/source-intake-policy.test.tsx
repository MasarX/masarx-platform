// source-intake-policy.test.tsx: the reply and workflow settings of one intake source.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import * as apiMod from '@/lib/api';
import { SourceIntakePolicy } from '@/modules/integrations/SourceIntakePolicy';

const SOURCE = 'src_test';
const READ = ['settings.read', 'webhooks.read', 'workflows.read'];
const WRITE = [...READ, 'settings.write'];
const POLICY = {
  version: 1,
  ack: { mode: 'accepted_async', response_mapping_id: 'map_reply' },
  validation: { hmac: 'REDACTED', idempotency: { header: 'Idempotency-Key', body_path: 'event.id' } },
  workflow: {
    template_id: 'wf_a',
    template_name: 'First',
    templates_by_intent: { 'shipment.delete': 'wf_x' },
  },
};
const DIRECTORY = {
  id: SOURCE,
  hmac_enabled: true,
  hmac_auth_config_id: 'cred_test',
  hmac_header: 'x-check',
  hmac_algorithm: 'sha256',
  hmac_signature_encoding: 'hex',
};

let approval = false;
let stored: Record<string, unknown>;
let own = false;
const resolution = () =>
  ({
    value: structuredClone(stored),
    resolved_from: own ? 'source' : 'global',
    ladder_path: [],
    settings_resolution_id: 'r1',
    override_of: null,
  }) as never;

function mockApi(directory: unknown = DIRECTORY) {
  vi.spyOn(apiMod, 'resolveSettings').mockImplementation(async () => resolution());
  vi.spyOn(apiMod, 'ui_get_resource_v1').mockResolvedValue(directory as never);
  vi.spyOn(apiMod, 'ui_list_resource_v1').mockImplementation(async (resource: string) => {
    const rows =
      resource === 'workflow_templates'
        ? [
            { id: 'wf_a', name: 'First', status: 'active' },
            { id: 'wf_b', name: 'Second', status: 'active' },
          ]
        : resource === 'settings_category_registry'
          ? [{ category: 'webhook_ingest_policy', approval_required: approval }]
          : [];
    return { rows, total: rows.length } as never;
  });
  const apply = vi.spyOn(apiMod, 'applySettingsValue').mockImplementation(async (_c, _s, value) => {
    stored = value as Record<string, unknown>;
    own = true;
    return { ok: true } as never;
  });
  const propose = vi.spyOn(apiMod, 'proposeSettingsChange').mockResolvedValue({} as never);
  return { apply, propose };
}

beforeEach(() => {
  approval = false;
  own = true;
  stored = structuredClone(POLICY);
});
afterEach(() => vi.restoreAllMocks());

async function chooseAndSave(label: RegExp, value: string, button = 'Save') {
  const user = userEvent.setup();
  await screen.findByTestId('source-intake-form');
  await waitFor(() => expect(screen.getByLabelText('Default workflow')).toBeEnabled());
  await user.selectOptions(screen.getByLabelText(label), value);
  await user.type(screen.getByLabelText('Reason for the change'), 'Test reason');
  await user.click(screen.getByRole('button', { name: button }));
}

describe('source request handling', () => {
  it('saves only the edited answer and puts the hidden signature check back', async () => {
    const { apply } = mockApi();
    const onDone = vi.fn();
    renderWithProviders(<SourceIntakePolicy sourceId={SOURCE} onDone={onDone} />, { capabilities: WRITE });
    await chooseAndSave(/new shipments/, 'wf_b');
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(apply).toHaveBeenCalledWith(
      'webhook_ingest_policy',
      { source: { id: SOURCE } },
      {
        ...POLICY,
        validation: {
          idempotency: POLICY.validation.idempotency,
          hmac: {
            enabled: true,
            auth_config_id: 'cred_test',
            header: 'x-check',
            algorithm: 'sha256',
            signature_encoding: 'hex',
          },
        },
        workflow: {
          ...POLICY.workflow,
          templates_by_intent: {
            'shipment.delete': 'wf_x',
            'shipment.create': { template_id: 'wf_b', template_name: 'Second' },
          },
        },
      },
      { justification: 'Test reason' },
    );
  });

  it('saves nothing when the signature check cannot be put back', async () => {
    const { apply } = mockApi({ id: SOURCE });
    renderWithProviders(<SourceIntakePolicy sourceId={SOURCE} onDone={vi.fn()} />, { capabilities: WRITE });
    await chooseAndSave(/Reply to the sender/, 'synchronous_success');
    expect(await screen.findByRole('alert')).toHaveTextContent(/protected value/);
    expect(apply).not.toHaveBeenCalled();
  });

  it('does not replace an inherited signature check it cannot see', async () => {
    own = false;
    const { apply } = mockApi();
    renderWithProviders(<SourceIntakePolicy sourceId={SOURCE} onDone={vi.fn()} />, { capabilities: WRITE });
    await chooseAndSave(/Reply to the sender/, 'synchronous_success');
    expect(await screen.findByRole('alert')).toHaveTextContent(/Edit the source/);
    expect(apply).not.toHaveBeenCalled();
  });

  it('shows a refusal without the server text', async () => {
    const { apply } = mockApi();
    apply.mockRejectedValue(new Error('violates row_level thing 23514'));
    const onDone = vi.fn();
    renderWithProviders(<SourceIntakePolicy sourceId={SOURCE} onDone={onDone} />, { capabilities: WRITE });
    await chooseAndSave(/Reply to the sender/, 'synchronous_success');
    expect(await screen.findByRole('alert')).toHaveTextContent('The change was not accepted.');
    expect(screen.queryByText(/23514/)).toBeNull();
    expect(onDone).not.toHaveBeenCalled();
  });

  it('sends the change for approval when the setting needs it', async () => {
    approval = true;
    const { apply, propose } = mockApi();
    renderWithProviders(<SourceIntakePolicy sourceId={SOURCE} onDone={vi.fn()} />, { capabilities: WRITE });
    await screen.findByRole('button', { name: 'Send for approval' });
    await chooseAndSave(/Reply to the sender/, 'synchronous_success', 'Send for approval');
    await waitFor(() => expect(propose).toHaveBeenCalledTimes(1));
    expect(apply).not.toHaveBeenCalled();
  });

  it('locks saving without the write permission and reading without the read permission', async () => {
    mockApi();
    const view = renderWithProviders(<SourceIntakePolicy sourceId={SOURCE} onDone={vi.fn()} />, {
      capabilities: READ,
    });
    await screen.findByTestId('source-intake-form');
    expect(screen.getByRole('button', { name: /Save/ })).toBeDisabled();
    view.unmount();
    renderWithProviders(<SourceIntakePolicy sourceId={SOURCE} onDone={vi.fn()} />, {
      capabilities: ['webhooks.read'],
    });
    expect(screen.queryByTestId('source-intake-form')).toBeNull();
  });

  it('is fully Arabic', async () => {
    mockApi();
    const { container } = renderWithProviders(<SourceIntakePolicy sourceId={SOURCE} onDone={vi.fn()} />, {
      capabilities: WRITE,
      locale: 'ar',
    });
    await screen.findByTestId('source-intake-form');
    await screen.findAllByRole('option', { name: 'Second' });
    expect(findUntranslated(container, ['First', 'Second'])).toEqual([]);
  });
});
