import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { CustomerMigrationModule } from '@/modules/integrations/customer-migration';
import * as api from '@/lib/api';

const sourceRow = {
  id: 'lms_logistics_legacy',
  display_name: 'Example Legacy CRM',
  provider_name: 'Example Source Provider',
  plugin_key: 'customer-logistics-migration',
  plugin_id: 'plg_customer_migration',
  plugin_version_id: 'plgv_customer_migration_1',
  plugin_binding_id: 'plgb_customer_migration_api_route',
  plugin_version_no: 1,
  plugin_status: 'active',
  plugin_version_status: 'active',
  plugin_binding_enabled: true,
  status: 'active',
};

const batchId = 'test-batch-001';
const migrationPayload = {
  client: { name: 'Example Migration Client', slug: 'example-migration-client' },
  customers: [
    { external_id: 'FIXTURE-001', name: 'Example Recipient One', phone: '+12025550101' },
    { external_id: 'FIXTURE-002', name: 'Example Recipient Two', phone: '+12025550102' },
  ],
};

type User = ReturnType<typeof userEvent.setup>;

const press = (user: User, name: RegExp) => user.click(screen.getByRole('button', { name }));

/** From the first step, with a saved source, to the step that checks the data. */
async function openCheckStep(user: User) {
  await screen.findByRole('option', { name: /Example Legacy CRM/i });
  await waitFor(() => expect(screen.getByRole('button', { name: /^Next: match/i })).toBeEnabled());
  await press(user, /^Next: match/i);
  await press(user, /^Next: check/i);
}

async function enterMigrationInput(
  user: ReturnType<typeof userEvent.setup>,
  payload: object = migrationPayload,
) {
  await user.type(screen.getByLabelText(/External batch ID/i), batchId);
  await user.click(screen.getByLabelText(/JSON payload/i));
  await user.paste(JSON.stringify(payload));
}

const secondSourceRow = {
  ...sourceRow,
  id: 'lms_second_source',
  display_name: 'Second Logistics Source',
};

const profileRow = {
  id: 'lmp_clients_customers',
  source_id: sourceRow.id,
  display_name: 'Clients and customers',
  status: 'active',
};

const secondProfileRow = {
  ...profileRow,
  id: 'lmp_second_profile',
  source_id: secondSourceRow.id,
  display_name: 'Second profile',
};

const importedClientRow = {
  id: 'cl_riyadh_fresh',
  name: 'Example Migration Client',
};

const importedRecipientRows = [
  { id: 'rec_1', name: 'Example Recipient One', external_id: 'FIXTURE-001' },
  { id: 'rec_2', name: 'Example Recipient Two', external_id: 'FIXTURE-002' },
];

const importJobRow = {
  id: 'imp_customer_migration',
  status: 'completed',
  kind: 'client_customer_migration',
  row_count: 3,
  error_count: 0,
};

const configResult: api.LogisticsCustomerMigrationConfigResult = {
  ok: true,
  source_id: sourceRow.id,
  profile_id: profileRow.id,
  plugin_id: sourceRow.plugin_id,
  plugin_version_id: sourceRow.plugin_version_id,
  plugin_binding_id: sourceRow.plugin_binding_id,
  decision_log_id: 'dlog_customer_migration_config',
  profile_config_sha256: 'a'.repeat(64),
  status: 'configured',
  onboarding_readiness: { ok: true, blocking_count: 0 },
};

const previewResult: api.LogisticsCustomerMigrationResult = {
  ok: true,
  request_id: importJobRow.id,
  import_job_id: importJobRow.id,
  request_key: `example-legacy-crm:${batchId}`,
  status: 'queued',
  mode: 'dry_run',
  plugin_id: sourceRow.plugin_id,
  plugin_version_id: sourceRow.plugin_version_id,
  plugin_binding_id: sourceRow.plugin_binding_id,
  imported_client_id: null,
  imported_recipient_ids: [],
  validation_summary: { clients: 1, recipients: 2, errors: [], ok: true },
  result_summary: { preview: true, would_create_clients: 1, would_import_recipients: 2 },
  redaction_summary: { secret_fields_redacted: 0, payload_sample: 'not_stored' },
  workflow_run_id: 'wfr_customer_migration_preview',
  decision_log_id: 'dlog_customer_migration_preview',
  domain_event_ids: ['evt_queued', 'evt_preview'],
  migration_item_ids: ['lmi_preview_client', 'lmi_preview_customer_1', 'lmi_preview_customer_2'],
  idempotency_reused: false,
};

const executeResult: api.LogisticsCustomerMigrationResult = {
  ...previewResult,
  status: 'completed',
  mode: 'execute',
  imported_client_id: importedClientRow.id,
  imported_recipient_ids: importedRecipientRows.map((row) => row.id),
  result_summary: { preview: false, imported_clients: 1, imported_recipients: 2 },
  workflow_run_id: 'wfr_customer_migration_execute',
  decision_log_id: 'dlog_customer_migration_execute',
  domain_event_ids: ['evt_queued', 'evt_running', 'evt_completed'],
  migration_item_ids: ['lmi_execute_client', 'lmi_execute_customer_1', 'lmi_execute_customer_2'],
};

function installBackendListReadback() {
  return vi.spyOn(api, 'ui_list_resource_v1').mockImplementation(async (resource: string) => {
    const rows =
      resource === 'logistics_migration_sources'
        ? [sourceRow, secondSourceRow]
        : resource === 'logistics_migration_profiles'
          ? [profileRow, secondProfileRow]
          : resource === 'clients'
            ? [importedClientRow]
            : resource === 'recipients'
              ? importedRecipientRows
              : resource === 'import_jobs'
                ? [importJobRow]
                : [];
    return { rows, total: rows.length } as never;
  });
}

const previewCapabilities = [
  'integration_plugins.read',
  'imports.read',
  'imports.write',
  'clients.read',
  'recipients.read',
  'audit_log.read',
  'workflows.read',
];

const fullCapabilities = [
  ...previewCapabilities,
  'integration_plugins.write',
  'integration_plugins.test',
  'integration_plugins.approve',
  'integration_plugins.activate',
  'clients.write',
  'recipients.write',
];

describe('CustomerMigrationModule', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('previews, executes, and shows same-context backend readback', async () => {
    const user = userEvent.setup();
    installBackendListReadback();
    const configSpy = vi
      .spyOn(api, 'ui_upsert_logistics_customer_migration_config_v1')
      .mockResolvedValue(configResult);
    const executeSpy = vi
      .spyOn(api, 'ui_execute_logistics_customer_migration_v1')
      .mockImplementation(async (args) => (args.dry_run ? previewResult : executeResult));

    renderWithProviders(<CustomerMigrationModule />, {
      capabilities: fullCapabilities,
    });

    expect(await screen.findByRole('heading', { name: /Customer migration/i })).toBeInTheDocument();
    await user.click(await screen.findByRole('radio', { name: /Set up a source/i }));
    expect(screen.getByLabelText(/^Source key$/i)).toHaveValue('example-legacy-crm');
    await press(user, /^Next: match/i);

    await press(user, /^Save config$/i);
    await waitFor(() => {
      expect(configSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          source_key: 'example-legacy-crm',
          mapping_rules: expect.objectContaining({
            version: 1,
            objects: expect.objectContaining({ client: expect.any(Object) }),
            collections: expect.objectContaining({ recipients: expect.any(Object) }),
          }),
          validation_rules: expect.objectContaining({
            version: 1,
            limits: { max_recipients: 100, max_payload_bytes: 262144 },
            conflict_policy: expect.objectContaining({ client_slug: 'fail' }),
          }),
        }),
      );
    });
    const facts = await screen.findByTestId('migration-setup-facts');
    expect(facts).toHaveTextContent(configResult.decision_log_id);
    expect(facts).toHaveTextContent('customer-logistics-migration');
    expect(facts).toHaveTextContent(/Plugin status\s*Active/);
    expect(facts).toHaveTextContent(/Ready to use\s*Ready/);

    await press(user, /^Next: check/i);
    expect(screen.getByLabelText(/External batch ID/i)).toHaveValue('');
    expect(screen.getByLabelText(/JSON payload/i)).toHaveValue('');
    await press(user, /^Check the data$/i);
    expect(screen.getByRole('alert')).toHaveTextContent('Enter an external batch ID');
    expect(screen.getByRole('button', { name: /^Next: create$/i })).toBeDisabled();
    expect(executeSpy).not.toHaveBeenCalled();

    await enterMigrationInput(user);
    await press(user, /^Check the data$/i);
    await waitFor(() =>
      expect(executeSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          dry_run: true,
          external_batch_id: batchId,
          payload: migrationPayload,
        }),
      ),
    );
    const checked = await screen.findByTestId('migration-check-result');
    expect(checked).toHaveTextContent('No problems found');
    expect(checked).toHaveTextContent('No private fields to hide.');
    expect(checked).not.toHaveTextContent('dry_run');

    await waitFor(() => expect(screen.getByRole('button', { name: /^Next: create$/i })).toBeEnabled());
    await press(user, /^Next: create$/i);
    expect(screen.getByRole('heading', { name: /^Create$/i })).toHaveFocus();
    expect(screen.getByText('Nothing is created until you confirm.')).toBeInTheDocument();
    expect(executeSpy).toHaveBeenCalledTimes(1);
    await press(user, /^Create client and recipients$/i);
    await waitFor(() =>
      expect(executeSpy).toHaveBeenLastCalledWith(expect.objectContaining({ dry_run: false })),
    );
    const made = await screen.findByTestId('migration-created-result');
    expect(made).toHaveTextContent(/Client\s*Example Migration Client/);
    expect(made).toHaveTextContent(/Recipients\s*2/);
    expect(made).toHaveTextContent('Example Recipient One, Example Recipient Two');
    expect(made).toHaveTextContent('First time for this batch');
    expect(made).toHaveTextContent(importJobRow.id);
    expect(made).toHaveTextContent('Done / 3 rows');
    expect(made).toHaveTextContent('wfr_customer_migration_execute');
    expect(made).toHaveTextContent('dlog_customer_migration_execute');
    expect(screen.queryByRole('button', { name: /^Create client and recipients$/i })).not.toBeInTheDocument();

    await press(user, /^Start another move$/i);
    await press(user, /^Next: match/i);
    await press(user, /^Next: check/i);
    expect(screen.getByLabelText(/External batch ID/i)).toHaveValue('');
    expect(screen.getByLabelText(/JSON payload/i)).toHaveValue('');
  });

  it('does not expose secret values in visible readback after preview', async () => {
    const user = userEvent.setup();
    installBackendListReadback();
    vi.spyOn(api, 'ui_execute_logistics_customer_migration_v1').mockResolvedValue({
      ...previewResult,
      redaction_summary: { secret_fields_redacted: 1, payload_sample: 'not_stored' },
    });

    renderWithProviders(<CustomerMigrationModule />, {
      capabilities: previewCapabilities,
    });

    await openCheckStep(user);
    await enterMigrationInput(user, { ...migrationPayload, credentials: { api_key: 'redacted-in-ui' } });
    await press(user, /^Check the data$/i);

    const checked = await screen.findByTestId('migration-check-result');
    expect(checked).not.toHaveTextContent('redacted-in-ui');
    expect(checked).toHaveTextContent('1 private field hidden.');
  });

  it('allows the check but blocks creating without client and recipient write access', async () => {
    const user = userEvent.setup();
    installBackendListReadback();
    const executeSpy = vi
      .spyOn(api, 'ui_execute_logistics_customer_migration_v1')
      .mockResolvedValue(previewResult);

    renderWithProviders(<CustomerMigrationModule />, {
      capabilities: previewCapabilities,
    });

    await openCheckStep(user);
    expect(screen.getByRole('button', { name: /^Check the data$/i })).toBeEnabled();
    await enterMigrationInput(user);
    await press(user, /^Check the data$/i);
    await screen.findByTestId('migration-check-result');
    await waitFor(() => expect(screen.getByRole('button', { name: /^Next: create$/i })).toBeEnabled());
    await press(user, /^Next: create$/i);
    expect(screen.getByRole('button', { name: /^Create client and recipients$/i })).toBeDisabled();
    expect(screen.getByText(/Client and recipient write access is required/i)).toBeInTheDocument();
    expect(executeSpy).toHaveBeenCalledTimes(1);
  });

  it('blocks mutations when required audit and workflow readback access is missing', async () => {
    const user = userEvent.setup();
    installBackendListReadback();
    const configSpy = vi.spyOn(api, 'ui_upsert_logistics_customer_migration_config_v1');
    const executeSpy = vi.spyOn(api, 'ui_execute_logistics_customer_migration_v1');

    renderWithProviders(<CustomerMigrationModule />, {
      capabilities: fullCapabilities.filter(
        (capability) => !['audit_log.read', 'workflows.read'].includes(capability),
      ),
    });

    await screen.findByRole('option', { name: /Example Legacy CRM/i });
    await press(user, /^Next: match/i);
    await press(user, /^Change this setup$/i);
    expect(screen.getByRole('button', { name: /^Save config$/i })).toBeDisabled();
    expect(screen.getByText(/audit read access are required to save configuration/i)).toBeInTheDocument();
    await press(user, /^Back$/i);
    await user.click(screen.getByRole('radio', { name: /Use a saved source/i }));
    await press(user, /^Next: match/i);
    await press(user, /^Next: check/i);
    expect(screen.getByRole('button', { name: /^Check the data$/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /^Next: create$/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /^Create$/i })).toBeDisabled();
    expect(screen.getByText(/audit, and workflow read access are required to check/i)).toBeInTheDocument();
    expect(configSpy).not.toHaveBeenCalled();
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it('keeps persisted backend validation failures visible in the same run context', async () => {
    const user = userEvent.setup();
    installBackendListReadback();
    vi.spyOn(api, 'ui_execute_logistics_customer_migration_v1').mockResolvedValue({
      ok: false,
      request_id: 'imp_validation_failed',
      import_job_id: 'imp_validation_failed',
      request_key: `example-legacy-crm:${batchId}`,
      status: 'failed',
      mode: 'dry_run',
      plugin_id: sourceRow.plugin_id,
      plugin_version_id: sourceRow.plugin_version_id,
      plugin_binding_id: sourceRow.plugin_binding_id,
      imported_recipient_ids: [],
      validation_summary: { clients: 0, recipients: 0, errors: 1 },
      result_summary: {},
      redaction_summary: { secret_fields_redacted: 0, payload_sample: 'not_stored' },
      workflow_run_id: 'wfr_validation_failed',
      decision_log_id: 'dlog_validation_failed',
      domain_event_ids: ['evt_validation_failed'],
      migration_item_ids: [],
      error: { code: 'validation_failed' },
    });

    renderWithProviders(<CustomerMigrationModule />, {
      capabilities: previewCapabilities,
    });

    await openCheckStep(user);
    await enterMigrationInput(user, { client: { name: 'Example Invalid Client' }, customers: [] });
    await press(user, /^Check the data$/i);

    const checked = await screen.findByTestId('migration-check-result');
    expect(checked).toHaveTextContent('Problems found');
    expect(checked).toHaveTextContent(/Problems\s*1/);
    expect(checked).toHaveTextContent('The data did not pass the check.');
    expect(checked).toHaveTextContent('validation_failed');
    expect(checked).toHaveTextContent('wfr_validation_failed');
    expect(checked).toHaveTextContent('dlog_validation_failed');
    expect(screen.getByRole('button', { name: /^Next: create$/i })).toBeDisabled();
  });

  it('names the row, the field and the reason of each problem without the submitted value', async () => {
    const user = userEvent.setup();
    installBackendListReadback();
    vi.spyOn(api, 'ui_execute_logistics_customer_migration_v1').mockResolvedValue({
      ...previewResult,
      ok: false,
      status: 'failed',
      validation_summary: {
        clients: 1,
        recipients: 2,
        errors: [
          { path: '$.recipients[1].phone_number', code: 'required', actual: '+12025550102' },
          { path: '$.client.slug', code: 'target_conflict' },
        ],
      },
      error: { code: 'validation_failed' },
    });
    renderWithProviders(<CustomerMigrationModule />, { capabilities: previewCapabilities });

    await openCheckStep(user);
    await enterMigrationInput(user);
    await press(user, /^Check the data$/i);

    const checked = await screen.findByTestId('migration-check-result');
    const phoneRow = within(checked).getByText('Phone number').closest('tr');
    expect(phoneRow).toHaveTextContent('2');
    expect(phoneRow).toHaveTextContent('This field is missing');
    expect(within(checked).getByText('Short name').closest('tr')).toHaveTextContent(
      'Already exists in MasarX',
    );
    expect(checked).not.toHaveTextContent('+12025550102');
    expect(checked).not.toHaveTextContent('$.recipients');
  });

  it('drops a passing check when the data changes, so unchecked data cannot be created', async () => {
    const user = userEvent.setup();
    installBackendListReadback();
    vi.spyOn(api, 'ui_execute_logistics_customer_migration_v1').mockResolvedValue(previewResult);
    renderWithProviders(<CustomerMigrationModule />, { capabilities: fullCapabilities });

    await openCheckStep(user);
    await enterMigrationInput(user);
    await press(user, /^Check the data$/i);
    await waitFor(() => expect(screen.getByRole('button', { name: /^Next: create$/i })).toBeEnabled());
    await user.type(screen.getByLabelText(/External batch ID/i), '-b');

    expect(screen.queryByTestId('migration-check-result')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Next: create$/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /^Create$/i })).toBeDisabled();
  });

  it('drops a passing check when a reload changes the saved rules', async () => {
    const user = userEvent.setup();
    const readSpy = installBackendListReadback();
    const executeSpy = vi
      .spyOn(api, 'ui_execute_logistics_customer_migration_v1')
      .mockResolvedValue(previewResult);
    const { queryClient } = renderWithProviders(<CustomerMigrationModule />, {
      capabilities: fullCapabilities,
    });

    await openCheckStep(user);
    await enterMigrationInput(user);
    await press(user, /^Check the data$/i);
    await waitFor(() => expect(screen.getByRole('button', { name: /^Next: create$/i })).toBeEnabled());
    await press(user, /^Next: create$/i);
    expect(screen.getByRole('button', { name: /^Create client and recipients$/i })).toBeEnabled();

    const read = readSpy.getMockImplementation()!;
    readSpy.mockImplementation(async (resource, ...rest) =>
      resource === 'logistics_migration_profiles'
        ? ({
            rows: [{ ...profileRow, validation_rules: { limits: { max_recipients: 1 } } }],
            total: 1,
          } as never)
        : read(resource, ...rest),
    );
    await act(() => queryClient.refetchQueries());

    await waitFor(() =>
      expect(screen.getByRole('button', { name: /^Create client and recipients$/i })).toBeDisabled(),
    );
    expect(executeSpy).toHaveBeenCalledTimes(1);
  });

  it('cannot leave the check step while a check runs', async () => {
    const user = userEvent.setup();
    installBackendListReadback();
    vi.spyOn(api, 'ui_execute_logistics_customer_migration_v1').mockReturnValue(new Promise(() => {}));
    renderWithProviders(<CustomerMigrationModule />, { capabilities: fullCapabilities });

    await openCheckStep(user);
    await enterMigrationInput(user);
    await press(user, /^Check the data$/i);
    expect(screen.getByRole('button', { name: /^Back$/i })).toBeDisabled();
  });

  it('reports data that is not JSON without quoting it', async () => {
    const user = userEvent.setup();
    installBackendListReadback();
    const executeSpy = vi.spyOn(api, 'ui_execute_logistics_customer_migration_v1');
    renderWithProviders(<CustomerMigrationModule />, { capabilities: fullCapabilities });

    await openCheckStep(user);
    await user.type(screen.getByLabelText(/External batch ID/i), batchId);
    await user.click(screen.getByLabelText(/JSON payload/i));
    await user.paste('Example Recipient One, +12025550101');
    await press(user, /^Check the data$/i);

    expect(screen.getByRole('alert')).toHaveTextContent('The data must be a valid JSON object.');
    expect(screen.getByRole('alert')).not.toHaveTextContent('Example Recipient');
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it('lists past moves in plain words', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'ui_list_resource_v1').mockImplementation(async (resource: string) => {
      const rows =
        resource === 'logistics_migration_requests'
          ? [
              {
                id: 'imp_past',
                import_job_id: 'imp_past',
                request_key: 'example-legacy-crm:past-batch',
                external_batch_id: 'past-batch',
                mode: 'dry_run',
                status: 'completed',
                validation_summary: { clients: 1, recipients: 4, errors: [] },
                redaction_summary: { secret_fields_redacted: 3 },
                updated_at: '2026-01-01T08:05:00Z',
              },
            ]
          : [];
      return { rows, total: rows.length } as never;
    });
    renderWithProviders(<CustomerMigrationModule />, { capabilities: previewCapabilities });

    await user.click(await screen.findByRole('button', { name: /^Past moves 1$/i }));
    const row = (await screen.findByText('past-batch')).closest('tr');
    expect(row).toHaveTextContent('Check only');
    expect(row).toHaveTextContent('Done');
    expect(row).toHaveTextContent('No client created');
    expect(row).toHaveTextContent('3 private fields hidden.');
    expect(row).not.toHaveTextContent('2026-01-01T');
  });

  it('clears stale profile and result when the operator changes source', async () => {
    const user = userEvent.setup();
    installBackendListReadback();
    vi.spyOn(api, 'ui_execute_logistics_customer_migration_v1').mockResolvedValue(previewResult);

    renderWithProviders(<CustomerMigrationModule />, { capabilities: previewCapabilities });

    await openCheckStep(user);
    await enterMigrationInput(user);
    await press(user, /^Check the data$/i);
    expect(await screen.findByTestId('migration-check-result')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: /Where from, done/i })).toBeEnabled());

    await press(user, /Where from, done/i);
    await user.selectOptions(screen.getByLabelText(/^Source$/i), secondSourceRow.id);
    expect(screen.getByLabelText(/^Profile$/i)).toHaveValue(secondProfileRow.id);
    expect(screen.getByRole('complementary', { name: 'This move' })).toHaveTextContent('Not checked yet');

    await press(user, /^Next: match/i);
    await press(user, /^Next: check/i);
    expect(screen.queryByTestId('migration-check-result')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Next: create$/i })).toBeDisabled();
  });
});
