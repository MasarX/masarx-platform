// customer-migration.tsx: moves one client and its recipients from another system in four steps.
// The server checks the data first (dry run). Creating is offered only for the data it checked.
import { useMemo, useState } from 'react';
import { PageHeader } from '@/components/PageHeader';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { KvGrid } from '@/components/KvGrid';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import { useCapability } from '@/lib/identity';
import { CAP } from '@/lib/capabilities';
import { useResourceList } from '@/lib/queries';
import * as api from '@/lib/api';
import { fill, useI18n } from '@/lib/i18n';
import { CountTabs } from './CountTabs';
import { GuidedStep, GuidedSteps } from './GuidedSteps';
import { CheckResult, CreatedResult, PastMoves, RulesTable } from './CustomerMigrationResults';
import { useMigrationWords } from './_migration-words';
import {
  DEFAULT_SETUP,
  SAMPLE_PAYLOAD,
  checkPassed,
  countOf,
  migrationTone,
  parseObject,
  readRules,
  setupFromSaved,
  type MigrationProfile,
  type MigrationRequest,
  type MigrationResult,
  type MigrationSetup,
  type MigrationSource,
} from './_customer-migration';

const M = 'integrationsCustomerMigration.customerMigrationModule';
const K = 'integrationsCustomerMigration.guided';
const COLUMNS = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 280px), 1fr))',
  gap: '0 16px',
} as const;

interface ImportJob extends Record<string, unknown> {
  id: string;
  status: string;
  row_count?: number | null;
}

interface NamedRow extends Record<string, unknown> {
  id: string;
  name?: string | null;
}

export function CustomerMigrationModule() {
  const { t, tCount, fmtNumber } = useI18n();
  const words = useMigrationWords();
  const canReadPlugin = useCapability(CAP.INTEGRATION_PLUGINS_READ);
  const canWritePlugin = useCapability(CAP.INTEGRATION_PLUGINS_WRITE);
  const canTestPlugin = useCapability(CAP.INTEGRATION_PLUGINS_TEST);
  const canApprovePlugin = useCapability(CAP.INTEGRATION_PLUGINS_APPROVE);
  const canActivatePlugin = useCapability(CAP.INTEGRATION_PLUGINS_ACTIVATE);
  const canReadImports = useCapability(CAP.IMPORTS_READ);
  const canWriteImports = useCapability(CAP.IMPORTS_WRITE);
  const canReadClients = useCapability(CAP.CLIENTS_READ);
  const canWriteClients = useCapability(CAP.CLIENTS_WRITE);
  const canReadRecipients = useCapability(CAP.RECIPIENTS_READ);
  const canWriteRecipients = useCapability(CAP.RECIPIENTS_WRITE);
  const canReadAudit = useCapability(CAP.AUDIT_LOG_READ);
  const canReadWorkflows = useCapability(CAP.WORKFLOWS_READ);
  const canConfigure =
    canReadPlugin && canWritePlugin && canTestPlugin && canApprovePlugin && canActivatePlugin && canReadAudit;
  const canPreview =
    canReadPlugin &&
    canReadImports &&
    canWriteImports &&
    canReadClients &&
    canReadRecipients &&
    canReadAudit &&
    canReadWorkflows;
  const canExecute = canPreview && canWriteClients && canWriteRecipients;

  const sourcesQuery = useResourceList<MigrationSource>('logistics_migration_sources', undefined, {
    enabled: canReadPlugin,
  });
  const profilesQuery = useResourceList<MigrationProfile>('logistics_migration_profiles', undefined, {
    enabled: canReadPlugin,
  });
  const requestsQuery = useResourceList<MigrationRequest>('logistics_migration_requests', undefined, {
    enabled: canReadImports,
  });
  const importJobsQuery = useResourceList<ImportJob>('import_jobs', undefined, {
    enabled: canReadImports,
  });
  const clientsQuery = useResourceList<NamedRow>('clients', undefined, { enabled: canReadClients });
  const recipientsQuery = useResourceList<NamedRow>('recipients', undefined, {
    enabled: canReadRecipients,
  });

  const [view, setView] = useState<'new' | 'past'>('new');
  const [step, setStep] = useState(0);
  const [moved, setMoved] = useState(false);
  const [wantsSetup, setWantsSetup] = useState(false);
  const [editsSaved, setEditsSaved] = useState(false);
  const [setup, setSetup] = useState<MigrationSetup>(DEFAULT_SETUP);
  const [sourceId, setSourceId] = useState('');
  const [profileId, setProfileId] = useState('');
  const [externalBatchId, setExternalBatchId] = useState('');
  const [payload, setPayload] = useState('');
  const [inputError, setInputError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'config' | 'preview' | 'execute' | null>(null);
  const [configResult, setConfigResult] = useState<api.LogisticsCustomerMigrationConfigResult | null>(null);
  const [lastCheck, setLastCheck] = useState<{ input: string; result: MigrationResult } | null>(null);
  const [created, setCreated] = useState<MigrationResult | null>(null);

  const sources = sourcesQuery.data?.rows ?? [];
  const selectedSourceId = sourceId || sources[0]?.id || '';
  const profilesForSource = (profilesQuery.data?.rows ?? []).filter(
    (profile) => profile.source_id === selectedSourceId,
  );
  const selectedProfileId = profilesForSource.some((profile) => profile.id === profileId)
    ? profileId
    : profilesForSource[0]?.id || '';
  const selectedSource = sources.find((source) => source.id === selectedSourceId);
  const selectedProfile = profilesForSource.find((profile) => profile.id === selectedProfileId);
  // A save just returned this pair, so it can be used before the list shows it.
  const savedPair = Boolean(
    configResult && sourceId === configResult.source_id && profileId === configResult.profile_id,
  );
  const runSourceId = selectedSourceId;
  const runProfileId = selectedProfileId || (savedPair ? profileId : '');
  const inSetup = wantsSetup || (sources.length === 0 && !savedPair);
  const setupReady = !inSetup && Boolean(runSourceId && runProfileId);
  // A check only counts for the exact input it ran on. Anything else that moves the source, the profile,
  // the rules, the batch or the data (a reload of the lists too) makes the data unchecked again.
  const checkInput = JSON.stringify([
    runSourceId,
    runProfileId,
    selectedProfile?.mapping_rules ?? null,
    selectedProfile?.validation_rules ?? null,
    externalBatchId.trim(),
    payload,
  ]);
  const check = lastCheck?.input === checkInput ? lastCheck.result : null;
  const passed = checkPassed(check);
  const finished = checkPassed(created);

  const clientNameById = useMemo(
    () => new Map((clientsQuery.data?.rows ?? []).flatMap((row) => (row.name ? [[row.id, row.name]] : []))),
    [clientsQuery.data],
  );

  function jobText(result: MigrationResult): string | null {
    const job = (importJobsQuery.data?.rows ?? []).find((row) => row.id === result.import_job_id);
    return job ? fill(tCount(`${M}.rows`, job.row_count ?? 0), { status: words.status(job.status) }) : null;
  }

  function goTo(next: number) {
    setMoved(true);
    setStep(next);
  }

  function clearResults() {
    setInputError(null);
    setLastCheck(null);
    setCreated(null);
  }

  function changeSource(nextSourceId: string) {
    setSourceId(nextSourceId);
    setProfileId('');
    setConfigResult(null);
    clearResults();
  }

  function chooseMode(next: 'saved' | 'setup') {
    setWantsSetup(next === 'setup');
    if (next === 'setup' && editsSaved) setSetup(DEFAULT_SETUP);
    setEditsSaved(false);
    setInputError(null);
  }

  function changeSavedSetup() {
    if (!selectedSource) return;
    setSetup(setupFromSaved(selectedSource, selectedProfile));
    setEditsSaved(true);
    setWantsSetup(true);
  }

  function edit(field: keyof MigrationSetup) {
    return (event: { target: { value: string } }) => {
      const { value } = event.target;
      setInputError(null);
      setSetup((previous) => ({ ...previous, [field]: value }));
    };
  }

  async function saveConfig() {
    if (!canConfigure) return;
    const mappingRules = parseObject(setup.mappingRules);
    const validationRules = parseObject(setup.validationRules);
    if (!mappingRules || !validationRules) {
      setInputError(t(`${K}.rulesNotValid`));
      return;
    }
    setInputError(null);
    setBusy('config');
    try {
      const response = await api.ui_upsert_logistics_customer_migration_config_v1({
        source_key: setup.sourceKey.trim(),
        display_name: setup.displayName.trim(),
        provider_name: setup.providerName.trim(),
        profile_key: setup.profileKey.trim(),
        profile_display_name: setup.profileName.trim(),
        auth_mode: 'api_key',
        mapping_rules: mappingRules,
        validation_rules: validationRules,
      });
      setConfigResult(response);
      setSourceId(response.source_id);
      setProfileId(response.profile_id);
      clearResults();
      setWantsSetup(false);
      await Promise.all([sourcesQuery.refetch(), profilesQuery.refetch()]);
      pushToast(t(`${M}.migrationConfigSaved`), 'good');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : t(`${M}.configSaveFailed`), 'danger');
    } finally {
      setBusy(null);
    }
  }

  async function run(mode: 'preview' | 'execute') {
    if ((mode === 'execute' ? !canExecute : !canPreview) || !setupReady) return;
    if (mode === 'execute' && (!passed || finished)) return;
    const batchId = externalBatchId.trim();
    if (!batchId || !payload.trim()) {
      setInputError(t(`${M}.enterAnExternalBatch`));
      pushToast(t(`${M}.enterAnExternalBatch`), 'warn');
      return;
    }
    const parsed = parseObject(payload);
    if (!parsed) {
      setInputError(t(`${K}.dataNotValid`));
      return;
    }
    setInputError(null);
    if (mode === 'preview') setLastCheck(null);
    setCreated(null);
    setBusy(mode);
    try {
      const response = await api.ui_execute_logistics_customer_migration_v1({
        source_id: runSourceId,
        profile_id: runProfileId,
        external_batch_id: batchId,
        payload: parsed,
        dry_run: mode === 'preview',
      });
      if (mode === 'preview') setLastCheck({ input: checkInput, result: response });
      else setCreated(response);
      await Promise.all([
        requestsQuery.refetch(),
        importJobsQuery.refetch(),
        clientsQuery.refetch(),
        recipientsQuery.refetch(),
      ]);
      const failedText =
        response.error?.code === 'validation_failed'
          ? t(`${M}.migrationValidationFailed`)
          : t(`${M}.migrationFailed`);
      const doneText =
        mode === 'preview' ? t(`${M}.migrationPreviewReady`) : t(`${M}.customerMigrationExecuted`);
      pushToast(response.ok === false ? failedText : doneText, response.ok === false ? 'warn' : 'good');
    } catch (err) {
      await Promise.all([requestsQuery.refetch(), importJobsQuery.refetch()]);
      pushToast(err instanceof Error ? err.message : t(`${M}.migrationFailed`), 'danger');
    } finally {
      setBusy(null);
    }
  }

  function startAnother() {
    setExternalBatchId('');
    setPayload('');
    clearResults();
    goTo(0);
  }

  if (!canReadPlugin || !canReadImports) {
    return (
      <StateView
        kind="denied"
        title={t(`${M}.customerMigrationIsNot`)}
        hint={t(`${M}.integrationPluginAndImport`)}
      />
    );
  }

  const notSaved = t(`${M}.notSaved`);
  const lineError = inputError ? (
    <p role="alert" style={{ color: 'var(--danger-ink)' }}>
      {inputError}
    </p>
  ) : null;
  const text = (field: keyof MigrationSetup, label: string) => (
    <label className="field">
      <span className="field__label">{label}</span>
      <input value={setup[field]} onChange={edit(field)} />
    </label>
  );
  const rulesBox = (field: 'mappingRules' | 'validationRules', label: string) => (
    <label className="field">
      <span className="field__label">{label}</span>
      <textarea className="mono" dir="ltr" value={setup[field]} onChange={edit(field)} rows={12} />
    </label>
  );
  const readiness = configResult?.onboarding_readiness;
  const versionStatus = selectedSource?.plugin_version_status ?? configResult?.status;
  const versionId = selectedSource?.plugin_version_id ?? configResult?.plugin_version_id;
  const bindingId = selectedSource?.plugin_binding_id ?? configResult?.plugin_binding_id;
  const code = (value: string | null | undefined) => (value ? <bdi className="mono">{value}</bdi> : notSaved);
  const setupFacts = (
    <div data-testid="migration-setup-facts" style={{ marginTop: 16 }}>
      <KvGrid
        rows={[
          {
            key: 'plugin',
            label: t(`${K}.plugin`),
            value: code(selectedSource?.plugin_key ?? configResult?.plugin_id),
          },
          {
            key: 'status',
            label: t(`${K}.pluginStatus`),
            value: versionStatus ? (
              <Chip kind={migrationTone(versionStatus)} label={words.status(versionStatus)} />
            ) : (
              notSaved
            ),
          },
          {
            key: 'readiness',
            label: t(`${K}.readiness`),
            value: readiness
              ? readiness.ok === true
                ? t(`${M}.ready`)
                : fill(t(`${M}.blocked`), { value: fmtNumber(countOf(readiness, 'blocking_count')) })
              : t(`${M}.notChecked`),
          },
        ]}
      />
      <details>
        <summary style={{ marginTop: 8, fontSize: 12.5, cursor: 'pointer' }}>{t(`${K}.references`)}</summary>
        <KvGrid
          rows={[
            { key: 'version', label: t(`${K}.pluginVersion`), value: code(versionId) },
            { key: 'binding', label: t(`${K}.pluginBinding`), value: code(bindingId) },
            { key: 'decision', label: t(`${K}.decision`), value: code(configResult?.decision_log_id) },
          ]}
        />
      </details>
    </div>
  );

  const rules = readRules(selectedProfile?.mapping_rules, selectedProfile?.validation_rules);
  const recipientLimit = countOf(
    selectedProfile?.validation_rules?.limits as Record<string, unknown> | undefined,
    'max_recipients',
  );
  const back = (to: number) => (
    <Button label={t(`${K}.back`)} disabled={busy != null} onClick={() => goTo(to)} />
  );

  const whereFrom = (
    <GuidedStep
      key="where"
      title={t(`${K}.stepWhere`)}
      hint={t(`${K}.stepWhereHint`)}
      focusTitle={moved}
      footer={
        <>
          <span />
          <Button
            kind="primary"
            label={t(`${K}.nextMatch`)}
            disabled={inSetup ? !setup.displayName.trim() : !setupReady}
            onClick={() => goTo(1)}
          />
        </>
      }
    >
      {sources.length > 0 ? (
        <fieldset
          style={{ border: 0, margin: '0 0 12px', padding: 0, display: 'flex', flexWrap: 'wrap', gap: 16 }}
        >
          <legend className="sr-only">{t(`${K}.stepWhere`)}</legend>
          {(['saved', 'setup'] as const).map((mode) => (
            <label key={mode} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minHeight: 24 }}>
              <input
                type="radio"
                name="migration-source-mode"
                checked={inSetup === (mode === 'setup')}
                onChange={() => chooseMode(mode)}
              />
              {mode === 'saved' ? t(`${K}.useSaved`) : t(`${K}.setUpSource`)}
            </label>
          ))}
        </fieldset>
      ) : null}
      {inSetup ? (
        <div style={COLUMNS}>
          {text('displayName', t(`${M}.sourceName`))}
          {text('sourceKey', t(`${M}.sourceKey`))}
          {text('providerName', t(`${M}.provider`))}
          {text('profileName', t(`${M}.profileName`))}
          {text('profileKey', t(`${M}.profileKey`))}
        </div>
      ) : (
        <>
          <div style={COLUMNS}>
            <label className="field">
              <span className="field__label">{t(`${M}.source2`)}</span>
              <select value={selectedSourceId} onChange={(event) => changeSource(event.target.value)}>
                {sources.map((source) => (
                  <option key={source.id} value={source.id}>
                    {source.display_name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="field__label">{t(`${M}.profile2`)}</span>
              <select
                value={selectedProfileId}
                onChange={(event) => {
                  setProfileId(event.target.value);
                  setConfigResult(null);
                  clearResults();
                }}
              >
                {profilesForSource.map((profile) => (
                  <option key={profile.id} value={profile.id}>
                    {profile.display_name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {setupReady || profilesQuery.isLoading ? null : (
            <p>
              {t(`${K}.noProfile`)}{' '}
              <Button size="sm" label={t(`${K}.changeSetup`)} onClick={changeSavedSetup} />
            </p>
          )}
        </>
      )}
    </GuidedStep>
  );

  const matchFields = (
    <GuidedStep
      key="match"
      title={t(`${K}.stepMatch`)}
      hint={inSetup ? t(`${K}.stepMatchSetupHint`) : t(`${K}.stepMatchHint`)}
      focusTitle={moved}
      footer={
        <>
          {back(0)}
          {inSetup ? (
            <Button
              kind="primary"
              label={busy === 'config' ? t(`${M}.saving`) : t(`${M}.saveConfig`)}
              disabled={!canConfigure || busy != null}
              onClick={() => void saveConfig()}
            />
          ) : (
            <span style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 8 }}>
              <Button label={t(`${K}.changeSetup`)} disabled={!selectedSource} onClick={changeSavedSetup} />
              <Button
                kind="primary"
                label={t(`${K}.nextCheck`)}
                disabled={!setupReady}
                onClick={() => goTo(2)}
              />
            </span>
          )}
        </>
      }
    >
      {inSetup ? (
        <>
          <div style={COLUMNS}>
            {rulesBox('mappingRules', t(`${M}.mappingRules`))}
            {rulesBox('validationRules', t(`${M}.validationRules`))}
          </div>
          {lineError}
          {canConfigure ? null : <p>{t(`${M}.pluginReadWriteTest`)}</p>}
        </>
      ) : (
        <>
          <RulesTable rows={rules} />
          {recipientLimit > 0 ? (
            <p className="state__hint">{tCount(`${K}.recipientLimit`, recipientLimit)}</p>
          ) : null}
          {setupFacts}
        </>
      )}
    </GuidedStep>
  );

  const checkData = (
    <GuidedStep
      key="check"
      title={t(`${K}.stepCheck`)}
      hint={t(`${K}.stepCheckHint`)}
      focusTitle={moved}
      footer={
        <>
          {back(1)}
          <span style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 8 }}>
            <Button
              kind={passed ? undefined : 'primary'}
              label={busy === 'preview' ? t(`${K}.checking`) : t(`${K}.runCheck`)}
              disabled={!canPreview || busy != null || !setupReady}
              onClick={() => void run('preview')}
            />
            <Button
              kind={passed ? 'primary' : undefined}
              label={t(`${K}.nextCreate`)}
              disabled={!passed || busy != null}
              onClick={() => goTo(3)}
            />
          </span>
        </>
      }
    >
      {canPreview ? null : <p>{t(`${M}.importWritePlusClient`)}</p>}
      <label className="field">
        <span className="field__label">{t(`${M}.externalBatchIdRequired`)}</span>
        <input
          value={externalBatchId}
          disabled={busy != null}
          onChange={(event) => {
            setExternalBatchId(event.target.value);
            clearResults();
          }}
          placeholder={t(`${M}.exampleBatch001`)}
          required
        />
      </label>
      <label className="field">
        <span className="field__label">{t(`${M}.jsonPayloadRequired`)}</span>
        <textarea
          className="mono"
          dir="ltr"
          value={payload}
          disabled={busy != null}
          onChange={(event) => {
            setPayload(event.target.value);
            clearResults();
          }}
          placeholder={SAMPLE_PAYLOAD}
          rows={14}
          required
        />
      </label>
      {lineError}
      {check ? <CheckResult result={check} jobText={jobText(check)} /> : null}
    </GuidedStep>
  );

  const recipientNames = (created?.imported_recipient_ids ?? []).map(
    (id) => (recipientsQuery.data?.rows ?? []).find((row) => row.id === id)?.name ?? id,
  );
  const createdClientId = created?.imported_client_id;
  const createStep = (
    <GuidedStep
      key="create"
      title={t(`${K}.stepCreate`)}
      hint={created ? undefined : t(`${K}.stepCreateHint`)}
      focusTitle={moved}
      footer={
        <>
          {back(2)}
          {finished ? (
            <Button kind="primary" label={t(`${K}.startAnother`)} onClick={startAnother} />
          ) : (
            <Button
              kind="primary"
              label={busy === 'execute' ? t(`${K}.creating`) : t(`${K}.createNow`)}
              disabled={!canExecute || busy != null || !setupReady || !passed}
              onClick={() => void run('execute')}
            />
          )}
        </>
      }
    >
      {created ? null : check ? (
        <KvGrid
          rows={[
            {
              key: 'clients',
              label: t(`${K}.clients`),
              value: fmtNumber(countOf(check?.validation_summary, 'clients')),
            },
            {
              key: 'recipients',
              label: t(`${K}.recipients`),
              value: fmtNumber(countOf(check?.validation_summary, 'recipients', 'customers')),
            },
          ]}
        />
      ) : (
        <p role="status">{t(`${K}.notCheckedYet`)}</p>
      )}
      {canExecute ? null : <p>{t(`${M}.clientAndRecipientWrite`)}</p>}
      {lineError}
      {created ? (
        <CreatedResult
          result={created}
          clientName={createdClientId ? (clientNameById.get(createdClientId) ?? createdClientId) : null}
          recipientNames={recipientNames}
          jobText={jobText(created)}
        />
      ) : null}
    </GuidedStep>
  );

  const sourceText = inSetup ? setup.displayName : selectedSource?.display_name;
  const profileText = inSetup ? setup.profileName : selectedProfile?.display_name;
  const past = requestsQuery.data?.rows ?? [];

  return (
    <section className="page">
      <PageHeader
        eyebrow={t(`${M}.integrations`)}
        titleAccent={t(`${M}.titleAccent`)}
        titlePlain={t(`${M}.titlePlain`)}
      />
      <CountTabs
        label={t(`${K}.views`)}
        tabs={[
          { id: 'new', label: t(`${K}.newMove`) },
          { id: 'past', label: t(`${K}.pastMoves`), count: past.length },
        ]}
        value={view}
        onChange={setView}
      />
      {view === 'past' ? (
        <PastMoves
          rows={past}
          clientNameById={clientNameById}
          loading={requestsQuery.isLoading}
          failed={requestsQuery.isError}
          onRetry={() => void requestsQuery.refetch()}
        />
      ) : sourcesQuery.isLoading ? (
        <StateView kind="loading" />
      ) : sourcesQuery.isError ? (
        <StateView kind="error" onRetry={() => void sourcesQuery.refetch()} />
      ) : (
        <>
          <GuidedSteps
            label={t(`${K}.steps`)}
            current={step}
            onSelect={goTo}
            steps={[
              { label: t(`${K}.stepWhere`), open: busy == null, done: step > 0 },
              { label: t(`${K}.stepMatch`), open: busy == null && step > 1, done: setupReady && step > 1 },
              { label: t(`${K}.stepCheck`), open: busy == null && setupReady && step > 2, done: passed },
              { label: t(`${K}.stepCreate`), open: busy == null && setupReady && passed, done: finished },
            ]}
          />
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'flex-start',
              gap: 16,
              padding: 16,
            }}
          >
            <div style={{ flex: '3 1 420px', minWidth: 0, maxWidth: '100%' }}>
              {[whereFrom, matchFields, checkData, createStep][step]}
            </div>
            <aside className="card" aria-label={t(`${K}.thisMove`)} style={{ flex: '1 1 260px' }}>
              <h2 style={{ margin: '0 0 8px', fontSize: 14 }}>{t(`${K}.thisMove`)}</h2>
              <KvGrid
                rows={[
                  {
                    key: 'source',
                    label: t(`${K}.from`),
                    value: sourceText ? <bdi>{sourceText}</bdi> : notSaved,
                  },
                  {
                    key: 'profile',
                    label: t(`${M}.profile2`),
                    value: profileText ? <bdi>{profileText}</bdi> : notSaved,
                  },
                  {
                    key: 'batch',
                    label: t(`${K}.batch`),
                    value: externalBatchId.trim() ? (
                      <bdi className="mono">{externalBatchId.trim()}</bdi>
                    ) : (
                      t(`${K}.notEntered`)
                    ),
                  },
                  {
                    key: 'check',
                    label: t(`${K}.lastCheck`),
                    value: check
                      ? passed
                        ? t(`${K}.checkPassed`)
                        : t(`${K}.checkFailed`)
                      : t(`${K}.notCheckedYet`),
                  },
                ]}
              />
            </aside>
          </div>
        </>
      )}
    </section>
  );
}
