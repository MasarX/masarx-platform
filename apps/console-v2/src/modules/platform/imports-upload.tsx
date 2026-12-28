// imports-upload.tsx: the file upload panel: choose a file, check the rows, then start.
// The page loads it when the operator opens it, so the page itself stays small.
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/Button';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import * as consoleApi from '@/lib/api';
import {
  getLookups,
  lookupRow,
  type ResourceImportStudioPrepareResult,
  type ResourceImportStudioStartResult,
} from '@/lib/api';
import { CAP } from '@/lib/capabilities';
import { englishT, fill, useFmtList, useI18n, type Translate } from '@/lib/i18n';
import { useCapability } from '@/lib/identity';
import { useResourceImportStudioPrepare, useResourceImportStudioStart, useResourceList } from '@/lib/queries';
import {
  diagnosticText,
  importErrorText,
  displayNumber,
  isPermissionDeniedError,
  kindOptions,
  normalizeMappingToken,
  objectRecord,
  sourceOptions,
  type FormatNumber,
  type TabularImportRunRow,
} from './imports-shared';

interface ImportClientOptionRow extends Record<string, unknown> {
  id?: string;
  client_id?: string;
  name?: string | null;
  slug?: string | null;
  status?: string | null;
}

interface ImportSenderOptionRow extends Record<string, unknown> {
  id?: string;
  sender_id?: string;
  client_id?: string | null;
  name?: string | null;
  brand_name?: string | null;
  client_label?: string | null;
  status?: string | null;
}

interface ImportRegistryColumn extends Record<string, unknown> {
  key?: string;
  label?: string;
  import?: Record<string, unknown>;
}

interface ImportRegistryResource extends Record<string, unknown> {
  key?: string;
  import?: Record<string, unknown>;
  columns?: ImportRegistryColumn[];
}

interface ImportFieldRule extends Record<string, unknown> {
  source_column: string;
  target_field: string;
  enabled: true;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map((entry) => String(entry ?? '').trim()).filter(Boolean) : [];
}

function registryResources(): ImportRegistryResource[] {
  const registry = objectRecord(consoleApi.getReadRegistry());
  if (Array.isArray(registry.resources)) {
    return registry.resources.map((entry) => objectRecord(entry) as ImportRegistryResource);
  }
  return Object.entries(registry).map(([key, entry]) => ({
    ...objectRecord(entry),
    key: String(objectRecord(entry).key ?? key),
  })) as ImportRegistryResource[];
}

function registryResource(key: string): ImportRegistryResource | null {
  return registryResources().find((resource) => String(resource.key ?? '') === key) ?? null;
}

function resourceImportPolicy(resourceKey: string): Record<string, unknown> {
  return objectRecord(registryResource(resourceKey)?.import);
}

function acceptedImportFormats(resourceKey: string): string[] {
  return stringArray(resourceImportPolicy(resourceKey).accepted_formats)
    .map((format) => format.toLowerCase().replace(/^\.+/, ''))
    .filter(Boolean);
}

function positivePolicyInteger(value: unknown): number | null {
  const raw = typeof value === 'number' ? value : Number(String(value ?? '').trim());
  if (!Number.isFinite(raw) || raw <= 0) return null;
  return Math.floor(raw);
}

function resourceImportLimit(resourceKey: string, key: 'max_file_bytes' | 'max_rows'): number | null {
  return positivePolicyInteger(resourceImportPolicy(resourceKey)[key]);
}

function formatByteLimit(bytes: number, t: Translate, fmtNumber: FormatNumber): string {
  const oneDecimal = { maximumFractionDigits: 1 };
  if (bytes >= 1024 * 1024) {
    return fill(t('platformImports.importSubmitPanel.megabytes'), {
      value: fmtNumber(bytes / (1024 * 1024), oneDecimal),
    });
  }
  if (bytes >= 1024) {
    return fill(t('platformImports.importSubmitPanel.kilobytes'), {
      value: fmtNumber(bytes / 1024, oneDecimal),
    });
  }
  return fill(t('platformImports.importSubmitPanel.bytes'), { value: fmtNumber(bytes) });
}

function acceptAttributeForFormats(formats: string[]): string {
  return formats.map((format) => `.${format}`).join(',');
}

function acceptedFormatsLabel(formats: string[], t: Translate): string {
  return formats.length > 0
    ? formats.map((format) => format.toUpperCase()).join('/')
    : t('platformImports.importSubmitPanel.configuredImport');
}

function fileExtension(file: File): string {
  return file.name.split('.').pop()?.trim().toLowerCase() ?? '';
}

function importConfig(column: ImportRegistryColumn): Record<string, unknown> {
  return objectRecord(column.import);
}

function columnImportEnabled(column: ImportRegistryColumn): boolean {
  const config = importConfig(column);
  if (config.enabled !== undefined) return config.enabled === true;
  const editMode = String(column.edit_mode ?? '').toLowerCase();
  return editMode !== 'none' && editMode !== 'read';
}

function columnMappingTokens(column: ImportRegistryColumn): string[] {
  return [column.key, column.label, ...stringArray(importConfig(column).aliases)]
    .map(normalizeMappingToken)
    .filter(Boolean);
}

function importDefaultValue(column: ImportRegistryColumn): unknown {
  const config = importConfig(column);
  if (Object.prototype.hasOwnProperty.call(config, 'default_value')) return config.default_value;
  const lookup = objectRecord(config.lookup);
  const options = Array.isArray(lookup.options) ? lookup.options.map(objectRecord) : [];
  const defaultOption = options.find((option) => option.is_default === true);
  return defaultOption && Object.prototype.hasOwnProperty.call(defaultOption, 'value')
    ? defaultOption.value
    : undefined;
}

function prefixedTokens(prefixes: string[], tokens: string[]): Set<string> {
  const out = new Set<string>();
  for (const prefix of prefixes) {
    const normalizedPrefix = normalizeMappingToken(prefix);
    if (!normalizedPrefix) continue;
    for (const token of tokens) {
      const normalizedToken = normalizeMappingToken(token);
      if (normalizedToken) out.add(normalizeMappingToken(`${normalizedPrefix}_${normalizedToken}`));
    }
  }
  return out;
}

function inferRulesFromHeaders(resourceKey: string, headers: string[]): ImportFieldRule[] {
  const resource = registryResource(resourceKey);
  const primaryColumns = Array.isArray(resource?.columns) ? resource.columns : [];
  const normalizedHeaders = headers
    .map((header) => ({ source: header, normalized: normalizeMappingToken(header) }))
    .filter((entry) => entry.normalized);
  const rules: ImportFieldRule[] = [];
  const seenTargets = new Set<string>();

  const addRule = (source: string, target: string) => {
    if (!source || !target || seenTargets.has(target)) return;
    seenTargets.add(target);
    rules.push({ source_column: source, target_field: target, enabled: true });
  };

  const addDefaultRule = (target: string, fixedValue: unknown) => {
    if (!target || fixedValue === undefined || seenTargets.has(target)) return;
    seenTargets.add(target);
    rules.push({
      source_column: `__default__${target.replace(/[^a-z0-9_.-]+/gi, '_')}`,
      target_field: target,
      enabled: true,
      value_mode: 'fixed',
      fixed_value: fixedValue,
    });
  };

  for (const header of normalizedHeaders) {
    for (const column of primaryColumns) {
      if (!columnImportEnabled(column)) continue;
      const key = String(column.key ?? '').trim();
      if (key && columnMappingTokens(column).includes(header.normalized)) addRule(header.source, key);
    }
  }

  for (const column of primaryColumns) {
    if (!columnImportEnabled(column)) continue;
    const key = String(column.key ?? '').trim();
    if (!key) continue;
    const config = importConfig(column);
    if (config.required === true) addDefaultRule(key, importDefaultValue(column));
  }

  const inlineRefs = primaryColumns
    .map((column) => ({
      key: String(column.key ?? '').trim(),
      reference: objectRecord(importConfig(column).reference),
    }))
    .filter((entry) => entry.reference.allow_inline_node === true);
  const targetCounts = inlineRefs.reduce<Record<string, number>>((acc, entry) => {
    const targetResource = String(entry.reference.resource ?? '').trim();
    if (targetResource) acc[targetResource] = (acc[targetResource] ?? 0) + 1;
    return acc;
  }, {});

  for (const ref of inlineRefs) {
    const nodeKey = String(ref.reference.inline_node_key ?? '').trim() || ref.key.replace(/_id$/i, '');
    const targetResource = String(ref.reference.resource ?? '').trim();
    const relatedResource = targetResource ? registryResource(targetResource) : null;
    const relatedColumns = Array.isArray(relatedResource?.columns) ? relatedResource.columns : [];
    const prefixes = stringArray(ref.reference.mapping_prefixes);
    const allowDirectMatch = (targetCounts[targetResource] ?? 0) <= 1 || nodeKey === 'destination_address';

    for (const header of normalizedHeaders) {
      for (const column of relatedColumns) {
        if (!columnImportEnabled(column)) continue;
        const key = String(column.key ?? '').trim();
        if (!key) continue;
        const tokens = columnMappingTokens(column);
        const prefixed = prefixedTokens(prefixes, tokens);
        if (prefixed.has(header.normalized) || (allowDirectMatch && tokens.includes(header.normalized))) {
          addRule(header.source, `${nodeKey}.${key}`);
        }
      }
    }

    const hasNodeRule = rules.some((rule) => rule.target_field.startsWith(`${nodeKey}.`));
    if (hasNodeRule) {
      for (const column of relatedColumns) {
        if (!columnImportEnabled(column)) continue;
        const key = String(column.key ?? '').trim();
        if (!key) continue;
        const config = importConfig(column);
        if (config.required === true) addDefaultRule(`${nodeKey}.${key}`, importDefaultValue(column));
      }
    }
  }

  return rules;
}

function parseCsvHeaderLine(text: string): string[] {
  const line = text.split(/\r?\n/).find((entry) => entry.trim().length > 0) ?? '';
  const headers: string[] = [];
  let current = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    const next = line[i + 1];
    if (ch === '"' && quoted && next === '"') {
      current += '"';
      i += 1;
    } else if (ch === '"') {
      quoted = !quoted;
    } else if (ch === ',' && !quoted) {
      headers.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  headers.push(current.trim());
  return headers.filter(Boolean);
}

async function inferFileRules(resourceKey: string, file: File): Promise<ImportFieldRule[]> {
  const extension = file.name.split('.').pop()?.trim().toLowerCase();
  if (extension !== 'csv' && file.type !== 'text/csv') return [];
  try {
    const sliced = file.slice(0, 64 * 1024);
    let headerText =
      typeof file.text === 'function'
        ? await file.text()
        : typeof sliced.text === 'function'
          ? await sliced.text()
          : typeof sliced.arrayBuffer === 'function'
            ? new TextDecoder().decode(await sliced.arrayBuffer())
            : typeof file.arrayBuffer === 'function'
              ? new TextDecoder().decode(await file.arrayBuffer())
              : typeof Response !== 'undefined'
                ? await new Response(sliced).text()
                : '';
    if (!headerText.trim() && typeof FileReader !== 'undefined') {
      headerText = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(reader.error ?? new Error('Unable to read import file header'));
        reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
        reader.readAsText(file.slice(0, 64 * 1024));
      });
    }
    return inferRulesFromHeaders(resourceKey, parseCsvHeaderLine(headerText));
  } catch {
    return [];
  }
}

function defaultImportSource(): string {
  const rows = getLookups('import_job_source')
    .slice()
    .sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0));
  return rows.find((row) => row.is_default)?.value ?? rows[0]?.value ?? '';
}

function preparedDryRun(result: ResourceImportStudioPrepareResult | null): Record<string, unknown> | null {
  const dryRun = result?.dry_run;
  return dryRun && typeof dryRun === 'object' ? (dryRun as Record<string, unknown>) : null;
}

function preparedRunId(result: ResourceImportStudioPrepareResult | null): string {
  const dryRun = preparedDryRun(result);
  return String(dryRun?.run_id ?? dryRun?.id ?? '').trim();
}

function startedRunRowFromResult(
  prepared: ResourceImportStudioPrepareResult | null,
  result: ResourceImportStudioStartResult,
  fallbackRunId: string,
): TabularImportRunRow {
  const dryRun = preparedDryRun(prepared) ?? {};
  const run = objectRecord(result.run);
  const id = String(run.id ?? run.run_id ?? dryRun.id ?? dryRun.run_id ?? fallbackRunId).trim();
  return {
    ...dryRun,
    ...run,
    id: id || fallbackRunId,
  } as TabularImportRunRow;
}

function preparedRowCount(result: ResourceImportStudioPrepareResult | null): number | null {
  const dryRun = preparedDryRun(result);
  const value = dryRun?.total_rows ?? dryRun?.row_count ?? dryRun?.valid_rows;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function preparedCount(result: ResourceImportStudioPrepareResult | null, key: string): number | null {
  const dryRun = preparedDryRun(result);
  const parsed = Number(dryRun?.[key]);
  return Number.isFinite(parsed) ? parsed : null;
}

function preparedArray(result: ResourceImportStudioPrepareResult | null, key: string): unknown[] {
  const value = preparedDryRun(result)?.[key];
  return Array.isArray(value) ? value : [];
}

function preparedDiagnostics(
  result: ResourceImportStudioPrepareResult | null,
  key: string,
): Record<string, unknown>[] {
  return preparedArray(result, key)
    .map(objectRecord)
    .filter((entry) => Object.keys(entry).length > 0);
}

function preparedResolvedRules(result: ResourceImportStudioPrepareResult | null): Array<{
  key: string;
  sourceColumn: string;
  targetField: string;
  enabled: boolean;
  note: string;
}> {
  return (Array.isArray(result?.resolved_rules) ? result.resolved_rules : [])
    .map(objectRecord)
    .map((rule, index) => {
      const sourceColumn = String(rule.source_column ?? rule.sourceColumn ?? '').trim();
      const targetField = String(rule.target_field ?? rule.targetField ?? '').trim();
      const note = String(
        rule.node_key ?? rule.target_resource ?? rule.reference_resource ?? rule.action ?? '',
      ).trim();
      return {
        key: `${sourceColumn}:${targetField}:${index}`,
        sourceColumn,
        targetField,
        enabled: rule.enabled !== false,
        note,
      };
    })
    .filter((rule) => rule.sourceColumn || rule.targetField);
}

function preparedHasBlockingIssues(result: ResourceImportStudioPrepareResult | null): boolean {
  return (
    (preparedCount(result, 'blocked_count') ?? 0) > 0 ||
    preparedArray(result, 'unresolved_targets').length > 0 ||
    preparedDiagnostics(result, 'blocking_diagnostics').length > 0
  );
}

type ImportMappingProfile = Record<string, unknown>;

type ImportProfileMode = 'none' | 'new' | 'update';

function asProfileRecord(value: unknown): ImportMappingProfile | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as ImportMappingProfile) : null;
}

function preparedProfileMatch(result: ResourceImportStudioPrepareResult | null): ImportMappingProfile | null {
  return asProfileRecord(result?.profile_match);
}

function preparedAvailableProfiles(result: ResourceImportStudioPrepareResult | null): ImportMappingProfile[] {
  return Array.isArray(result?.available_profiles)
    ? result.available_profiles
        .map(asProfileRecord)
        .filter((profile): profile is ImportMappingProfile => Boolean(profile))
    : [];
}

function profileId(profile: ImportMappingProfile | null | undefined): string {
  if (!profile) return '';
  return String(profile.id ?? profile.profile_id ?? profile.mapping_config_id ?? '').trim();
}

function profileName(profile: ImportMappingProfile | null | undefined): string {
  if (!profile) return '';
  return String(
    profile.profile_name ?? profile.name ?? profile.label ?? profile.mapping_key ?? profileId(profile) ?? '',
  ).trim();
}

function profileMeta(profile: ImportMappingProfile | null | undefined, t: Translate): string {
  if (!profile) return '';
  const parts = [
    profile.write_mode
      ? fill(t('platformImports.importSubmitPanel.profileMode'), { value: String(profile.write_mode) })
      : '',
    profile.sheet_hint
      ? fill(t('platformImports.importSubmitPanel.profileSheet'), { value: String(profile.sheet_hint) })
      : '',
    profile.header_fingerprint
      ? fill(t('platformImports.importSubmitPanel.profileFingerprint'), {
          value: String(profile.header_fingerprint),
        })
      : '',
  ].filter(Boolean);
  return parts.join(' · ');
}

function fallbackProfileName(resourceKey: string, t: Translate): string {
  const trimmed = resourceKey.trim();
  return trimmed
    ? fill(t('platformImports.importSubmitPanel.defaultProfileName'), { kind: trimmed })
    : t('platformImports.importSubmitPanel.tabularImport');
}

function clientOptionId(row: ImportClientOptionRow): string {
  return String(row.client_id ?? row.id ?? '').trim();
}

function clientOptionLabel(row: ImportClientOptionRow, t: Translate): string {
  const label = String(row.name ?? row.slug ?? clientOptionId(row) ?? '').trim();
  const status = String(row.status ?? '').trim();
  return [
    label || t('platformImports.importSubmitPanel.unnamedClient'),
    status ? fill(t('platformImports.importSubmitPanel.clientStatus'), { value: status }) : '',
  ]
    .filter(Boolean)
    .join(' - ');
}

function senderOptionId(row: ImportSenderOptionRow): string {
  return String(row.sender_id ?? row.id ?? '').trim();
}

function senderOptionLabel(row: ImportSenderOptionRow, t: Translate): string {
  const label = String(row.name ?? row.brand_name ?? senderOptionId(row) ?? '').trim();
  const client = String(row.client_label ?? '').trim();
  return [
    label || t('platformImports.importSubmitPanel.unnamedSender'),
    client ? fill(t('platformImports.importSubmitPanel.senderClient'), { value: client }) : '',
  ]
    .filter(Boolean)
    .join(' - ');
}

function normalizeWriteMode(value: unknown): 'create' | 'upsert' {
  return String(value ?? '')
    .trim()
    .toLowerCase() === 'upsert'
    ? 'upsert'
    : 'create';
}

function importWriteModeOptions(
  resourceKey: string,
  t: Translate,
): Array<{ value: 'create' | 'upsert'; label: string }> {
  const policy = resourceImportPolicy(resourceKey);
  const identityColumns = stringArray(policy.identity_columns);
  const allowUpsert = policy.allow_upsert === true && identityColumns.length > 0;
  const allowed = allowUpsert ? new Set(['create', 'upsert']) : new Set(['create']);
  const lookupRows = getLookups('tabular_import_write_mode')
    .slice()
    .sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0))
    .filter((row) => allowed.has(row.value));

  if (lookupRows.length > 0) {
    return lookupRows.map((row) => ({
      value: normalizeWriteMode(row.value),
      label: row.label,
    }));
  }

  return Array.from(allowed).map((value) => ({
    value: normalizeWriteMode(value),
    label:
      value === 'upsert'
        ? t('platformImports.importSubmitPanel.upsert')
        : t('platformImports.importSubmitPanel.create'),
  }));
}

function defaultImportWriteMode(resourceKey: string): 'create' | 'upsert' {
  const options = importWriteModeOptions(resourceKey, englishT);
  const policyDefault = normalizeWriteMode(resourceImportPolicy(resourceKey).default_write_mode);
  return options.some((option) => option.value === policyDefault)
    ? policyDefault
    : (options[0]?.value ?? 'create');
}

export function ImportSubmitPanel({
  onClose,
  onRunStarted,
  organizationId,
}: {
  onClose: () => void;
  onRunStarted?: (run: TabularImportRunRow, result: ResourceImportStudioStartResult) => void;
  organizationId?: string | null;
}) {
  const fieldId = useId();
  const { t, tCount, fmtNumber } = useI18n();
  const [kind, setKind] = useState('shipments');
  const fmtList = useFmtList();
  const [source, setSource] = useState(defaultImportSource);
  const [writeMode, setWriteMode] = useState<'create' | 'upsert'>(() => defaultImportWriteMode('shipments'));
  const [file, setFile] = useState<File | null>(null);
  const [pastedCsv, setPastedCsv] = useState('');
  const [pastedCsvFileName, setPastedCsvFileName] = useState('');
  const [prepared, setPrepared] = useState<ResourceImportStudioPrepareResult | null>(null);
  const [profileMode, setProfileMode] = useState<ImportProfileMode>('none');
  const [selectedProfileId, setSelectedProfileId] = useState('');
  const [saveProfileName, setSaveProfileName] = useState('');
  const [selectedClientId, setSelectedClientId] = useState('');
  const [selectedSenderId, setSelectedSenderId] = useState('');
  const [localPrepareError, setLocalPrepareError] = useState<Error | null>(null);

  const prepareMutation = useResourceImportStudioPrepare();
  const startMutation = useResourceImportStudioStart();
  const importStudioErrorRef = useRef<HTMLDivElement | null>(null);
  const canWriteShipments = useCapability(CAP.SHIPMENTS_WRITE);
  const tenantClientFilter = useMemo(
    () => (organizationId ? { filter: { organization_id: organizationId } } : undefined),
    [organizationId],
  );
  const clientOptionsQuery = useResourceList<ImportClientOptionRow>('client_summary', tenantClientFilter, {
    enabled: kind === 'shipments' && Boolean(organizationId),
  });
  const senderFilter = useMemo(() => {
    if (selectedClientId) return { filter: { client_id: selectedClientId } };
    return organizationId ? { filter: { organization_id_resolved: organizationId } } : undefined;
  }, [organizationId, selectedClientId]);
  const senderOptionsQuery = useResourceList<ImportSenderOptionRow>('sender_summary', senderFilter, {
    enabled: kind === 'shipments' && (Boolean(organizationId) || Boolean(selectedClientId)),
  });

  const runId = preparedRunId(prepared);
  const preparedRows = preparedRowCount(prepared);
  const preparedWillCreate = preparedCount(prepared, 'will_create');
  const preparedWillUpdate = preparedCount(prepared, 'will_update');
  const preparedWillSkip = preparedCount(prepared, 'will_skip');
  const preparedBlockedCount = preparedCount(prepared, 'blocked_count');
  const preparedWarningCount = preparedCount(prepared, 'warning_count');
  const preparedUnresolvedTargets = preparedArray(prepared, 'unresolved_targets')
    .map((value) => String(value ?? '').trim())
    .filter(Boolean);
  const preparedBlockingDiagnostics = preparedDiagnostics(prepared, 'blocking_diagnostics');
  const preparedWarningDiagnostics = preparedDiagnostics(prepared, 'warning_diagnostics');
  const resolvedRules = preparedResolvedRules(prepared);
  const hasPreparedBlockingIssues = preparedHasBlockingIssues(prepared);
  const matchedProfile = preparedProfileMatch(prepared);
  const availableProfiles = preparedAvailableProfiles(prepared);
  const selectedProfile =
    availableProfiles.find((profile) => profileId(profile) === selectedProfileId) ?? matchedProfile;
  const writeModeOptions = useMemo(() => importWriteModeOptions(kind, t), [kind, t]);
  const acceptedFormats = useMemo(() => acceptedImportFormats(kind), [kind]);
  const fileAccept = useMemo(() => acceptAttributeForFormats(acceptedFormats), [acceptedFormats]);
  const fileLabel = useMemo(
    () =>
      fill(t('platformImports.importSubmitPanel.formatsFile'), {
        formats: acceptedFormatsLabel(acceptedFormats, t),
      }),
    [acceptedFormats, t],
  );
  const maxFileBytes = useMemo(() => resourceImportLimit(kind, 'max_file_bytes'), [kind]);
  const maxImportRows = useMemo(() => resourceImportLimit(kind, 'max_rows'), [kind]);
  const acceptsCsv = acceptedFormats.includes('csv');
  const hasPastedCsv = acceptsCsv && pastedCsv.trim().length > 0;
  const hasImportInput = Boolean(file) || hasPastedCsv;
  const clientRows = useMemo(
    () => (clientOptionsQuery.data?.rows ?? []).filter((row) => clientOptionId(row)),
    [clientOptionsQuery.data],
  );
  const senderRows = useMemo(
    () => (senderOptionsQuery.data?.rows ?? []).filter((row) => senderOptionId(row)),
    [senderOptionsQuery.data],
  );
  const isBusy = prepareMutation.isPending || startMutation.isPending;
  const importStudioError = localPrepareError ?? prepareMutation.error ?? startMutation.error;
  const importStudioPermissionDenied = isPermissionDeniedError(importStudioError);
  const canStartPreparedRun =
    Boolean(runId) &&
    !isBusy &&
    !hasPreparedBlockingIssues &&
    (kind !== 'shipments' || canWriteShipments) &&
    (profileMode !== 'new' || saveProfileName.trim().length > 0) &&
    (profileMode !== 'update' || selectedProfileId.length > 0);

  useEffect(() => {
    if (!importStudioError) return;
    const errorNode = importStudioErrorRef.current;
    if (typeof errorNode?.scrollIntoView !== 'function') return;
    errorNode.scrollIntoView({ block: 'start', behavior: 'auto' });
  }, [importStudioError]);

  useEffect(() => {
    if (kind !== 'shipments') return;
    if (!selectedClientId && clientRows.length === 1) {
      setSelectedClientId(clientOptionId(clientRows[0]));
    }
  }, [clientRows, kind, selectedClientId]);

  useEffect(() => {
    if (kind !== 'shipments') return;
    if (selectedClientId && !clientRows.some((row) => clientOptionId(row) === selectedClientId)) {
      setSelectedClientId('');
      setSelectedSenderId('');
    }
  }, [clientRows, kind, selectedClientId]);

  useEffect(() => {
    if (kind !== 'shipments') return;
    if (!selectedSenderId && senderRows.length === 1) {
      setSelectedSenderId(senderOptionId(senderRows[0]));
    }
  }, [kind, selectedSenderId, senderRows]);

  useEffect(() => {
    if (kind !== 'shipments') return;
    if (selectedSenderId && !senderRows.some((row) => senderOptionId(row) === selectedSenderId)) {
      setSelectedSenderId('');
    }
  }, [kind, selectedSenderId, senderRows]);

  function resetPreparedRun() {
    setPrepared(null);
    setProfileMode('none');
    setSelectedProfileId('');
    setSaveProfileName('');
    setLocalPrepareError(null);
    prepareMutation.reset();
    startMutation.reset();
  }

  function pastedCsvFile(): File | null {
    if (!hasPastedCsv) return null;
    const fallbackName = `${kind}-pasted-import.csv`;
    const name = pastedCsvFileName.trim() || fallbackName;
    const safeName = name.toLowerCase().endsWith('.csv') ? name : `${name}.csv`;
    const csvFile = new File([pastedCsv], safeName, { type: 'text/csv' });
    if (typeof csvFile.text !== 'function') {
      Object.defineProperty(csvFile, 'text', {
        configurable: true,
        value: async () => pastedCsv,
      });
    }
    return csvFile;
  }

  useEffect(() => {
    if (!writeModeOptions.some((option) => option.value === writeMode)) {
      setWriteMode(defaultImportWriteMode(kind));
      resetPreparedRun();
    }
  }, [kind, writeMode, writeModeOptions]);

  async function prepareFile() {
    const importFile = file ?? pastedCsvFile();
    if (!importFile) {
      const error = new Error(
        fill(t('platformImports.importSubmitPanel.chooseFileOrPaste'), { file: fileLabel }),
      );
      setLocalPrepareError(error);
      pushToast(error.message, 'warn');
      return;
    }
    if (acceptedFormats.length === 0) {
      const error = new Error(fill(t('platformImports.importSubmitPanel.noAcceptedFormats'), { kind }));
      setLocalPrepareError(error);
      pushToast(error.message, 'danger');
      return;
    }
    const extension = fileExtension(importFile);
    if (!acceptedFormats.includes(extension)) {
      const error = new Error(
        fill(t('platformImports.importSubmitPanel.fileTypeNotAccepted'), {
          extension: extension || t('shell.unknown'),
          kind,
          formats: fmtList(acceptedFormats),
        }),
      );
      setLocalPrepareError(error);
      pushToast(error.message, 'warn');
      return;
    }
    if (importFile.size <= 0) {
      const error = new Error(t('platformImports.importSubmitPanel.emptyFile'));
      setLocalPrepareError(error);
      pushToast(error.message, 'warn');
      return;
    }
    if (maxFileBytes != null && importFile.size > maxFileBytes) {
      const error = new Error(
        fill(t('platformImports.importSubmitPanel.fileTooLarge'), {
          size: formatByteLimit(importFile.size, t, fmtNumber),
          limit: formatByteLimit(maxFileBytes, t, fmtNumber),
          kind,
        }),
      );
      setLocalPrepareError(error);
      pushToast(error.message, 'warn');
      return;
    }
    setLocalPrepareError(null);

    const scopeContext: Record<string, unknown> = { source };
    if (organizationId) {
      scopeContext.tenant = organizationId;
      scopeContext.organization_id = organizationId;
    }
    if (kind === 'shipments') {
      if (selectedClientId) scopeContext.client = selectedClientId;
      if (selectedSenderId) scopeContext.sender = selectedSenderId;
    }

    const inferredRules = await inferFileRules(kind, importFile);

    prepareMutation.mutate(
      {
        file: importFile,
        resource_key: kind,
        write_mode: writeMode,
        rule_source: inferredRules.length > 0 ? 'manual' : 'auto',
        ...(inferredRules.length > 0 ? { rules: inferredRules } : {}),
        scope_context: scopeContext,
      },
      {
        onSuccess: (res) => {
          setPrepared(res);
          const match = preparedProfileMatch(res);
          const profiles = preparedAvailableProfiles(res);
          const defaultProfile = match ?? profiles[0] ?? null;
          setProfileMode('none');
          setSelectedProfileId(profileId(defaultProfile));
          setSaveProfileName(profileName(defaultProfile) || fallbackProfileName(kind, t));
          const rows = preparedRowCount(res);
          pushToast(
            fill(tCount('platformImports.importSubmitPanel.importFilePreparedRows', rows ?? 0), {
              kind: String(kind),
            }),
            'good',
          );
        },
        onError: (err: Error) =>
          pushToast(
            fill(t('platformImports.importSubmitPanel.importFilePrepareFailed'), {
              message: String(err.message),
            }),
            'danger',
          ),
      },
    );
  }

  function startPreparedRun() {
    if (!runId) {
      pushToast(t('platformImports.importSubmitPanel.prepareTheImportFile'), 'warn');
      return;
    }
    if (hasPreparedBlockingIssues) {
      pushToast(t('platformImports.importSubmitPanel.fixBlockedRowsAnd'), 'warn');
      return;
    }
    if (kind === 'shipments' && !canWriteShipments) {
      pushToast(t('platformImports.importSubmitPanel.startingShipmentImportsRequires'), 'warn');
      return;
    }
    if (profileMode === 'new' && !saveProfileName.trim()) {
      pushToast(t('platformImports.importSubmitPanel.enterAMappingProfile'), 'warn');
      return;
    }
    if (profileMode === 'update' && !selectedProfileId) {
      pushToast(t('platformImports.importSubmitPanel.selectAMappingProfile'), 'warn');
      return;
    }

    const saveProfile =
      profileMode === 'new'
        ? { mode: 'new', profile_name: saveProfileName.trim() }
        : profileMode === 'update'
          ? {
              mode: 'update',
              profile_id: selectedProfileId,
              profile_name:
                saveProfileName.trim() || profileName(selectedProfile) || fallbackProfileName(kind, t),
            }
          : null;

    startMutation.mutate(saveProfile ? { run_id: runId, save_profile: saveProfile } : { run_id: runId }, {
      onSuccess: (res) => {
        pushToast(
          fill(t('platformImports.importSubmitPanel.importStarted'), { runId: String(runId) }),
          'good',
        );
        if (onRunStarted) {
          onRunStarted(startedRunRowFromResult(prepared, res, runId), res);
        } else {
          onClose();
        }
      },
      onError: (err: Error) =>
        pushToast(
          fill(t('platformImports.importSubmitPanel.importStartFailed'), { message: String(err.message) }),
          'danger',
        ),
    });
  }

  return (
    <div data-testid="imports-submit-modal">
      <p className="state__hint">{t('platformImports.importSubmitPanel.fileUploadsArePrepared')}</p>
      {importStudioError ? (
        <div ref={importStudioErrorRef} data-testid="resource-import-studio-error">
          <StateView
            kind={importStudioPermissionDenied ? 'denied' : 'error'}
            capability={importStudioPermissionDenied ? CAP.MAPPINGS_WRITE : undefined}
            title={
              importStudioPermissionDenied
                ? t('platformImports.importSubmitPanel.importStudioPermissionDenied')
                : t('platformImports.importSubmitPanel.importStudioActionFailed')
            }
            hint={importErrorText(importStudioError, t)}
          />
        </div>
      ) : null}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: '120px 1fr',
          gap: 10,
          alignItems: 'center',
          padding: '0 4px',
          marginTop: 8,
        }}
      >
        <label className="mono" htmlFor="resource-import-studio-kind">
          {t('platformImports.importSubmitPanel.kind')}
        </label>
        <select
          id="resource-import-studio-kind"
          className="dt-inline-input"
          value={kind}
          aria-label={t('platformImports.importSubmitPanel.kind')}
          onChange={(e) => {
            const nextKind = e.target.value;
            setKind(nextKind);
            setWriteMode(defaultImportWriteMode(nextKind));
            resetPreparedRun();
          }}
        >
          {kindOptions(t).map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        <label className="mono" htmlFor="resource-import-studio-source">
          {t('platformImports.importSubmitPanel.source')}
        </label>
        <select
          id="resource-import-studio-source"
          className="dt-inline-input"
          value={source}
          aria-label={t('platformImports.importSubmitPanel.source')}
          onChange={(e) => {
            setSource(e.target.value);
            resetPreparedRun();
          }}
        >
          {sourceOptions(t).map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        <label className="mono" htmlFor="resource-import-studio-write-mode">
          {t('platformImports.importSubmitPanel.writeMode')}
        </label>
        <select
          id="resource-import-studio-write-mode"
          className="dt-inline-input"
          value={writeMode}
          aria-label={t('platformImports.importSubmitPanel.writeMode')}
          onChange={(e) => {
            setWriteMode(normalizeWriteMode(e.target.value));
            resetPreparedRun();
          }}
        >
          {writeModeOptions.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        {kind === 'shipments' ? (
          <>
            <label className="mono" htmlFor="resource-import-studio-client">
              {t('platformImports.importSubmitPanel.client')}
            </label>
            <select
              id="resource-import-studio-client"
              className="dt-inline-input"
              value={selectedClientId}
              aria-label={t('platformImports.importSubmitPanel.importClient')}
              data-testid="resource-import-studio-client"
              disabled={isBusy || clientRows.length === 0}
              onChange={(e) => {
                setSelectedClientId(e.target.value);
                setSelectedSenderId('');
                resetPreparedRun();
              }}
            >
              <option value="">{t('platformImports.importSubmitPanel.selectClientOrMap')}</option>
              {clientRows.map((client) => {
                const id = clientOptionId(client);
                return (
                  <option key={id} value={id}>
                    {clientOptionLabel(client, t)}
                  </option>
                );
              })}
            </select>
            <label className="mono" htmlFor="resource-import-studio-sender">
              {t('platformImports.importSubmitPanel.sender')}
            </label>
            <select
              id="resource-import-studio-sender"
              className="dt-inline-input"
              value={selectedSenderId}
              aria-label={t('platformImports.importSubmitPanel.importSender')}
              data-testid="resource-import-studio-sender"
              disabled={isBusy || senderRows.length === 0}
              onChange={(e) => {
                setSelectedSenderId(e.target.value);
                resetPreparedRun();
              }}
            >
              <option value="">{t('platformImports.importSubmitPanel.selectSenderOrMap')}</option>
              {senderRows.map((sender) => {
                const id = senderOptionId(sender);
                return (
                  <option key={id} value={id}>
                    {senderOptionLabel(sender, t)}
                  </option>
                );
              })}
            </select>
          </>
        ) : null}
        <label className="mono" htmlFor="resource-import-studio-file">
          {t('platformImports.importSubmitPanel.file')}
        </label>
        <input
          id="resource-import-studio-file"
          className="dt-inline-input"
          type="file"
          accept={fileAccept}
          aria-label={fileLabel}
          onChange={(e) => {
            setFile(e.target.files?.[0] ?? null);
            if (e.target.files?.[0]) {
              setPastedCsv('');
            }
            resetPreparedRun();
          }}
        />
        <label className="mono">{t('platformImports.importSubmitPanel.importLimits')}</label>
        <div className="state__hint" data-testid="resource-import-studio-limits">
          {[
            maxFileBytes == null
              ? null
              : fill(t('platformImports.importSubmitPanel.fileLimit'), {
                  value: formatByteLimit(maxFileBytes, t, fmtNumber),
                }),
            maxImportRows == null
              ? null
              : fill(t('platformImports.importSubmitPanel.rowsLimit'), { value: fmtNumber(maxImportRows) }),
          ]
            .filter(Boolean)
            .join(' - ') || t('platformImports.importSubmitPanel.noRowDrivenLimits')}
        </div>
        {acceptsCsv ? (
          <>
            <label className="mono" htmlFor="resource-import-studio-pasted-csv">
              {t('platformImports.importSubmitPanel.pasteCsvRows')}
            </label>
            <textarea
              id="resource-import-studio-pasted-csv"
              className="dt-inline-input"
              value={pastedCsv}
              aria-label={t('platformImports.importSubmitPanel.pasteCsvContent')}
              data-testid="resource-import-studio-pasted-csv"
              disabled={isBusy || Boolean(file)}
              placeholder={t('platformImports.importSubmitPanel.trackingNumberRecipientName')}
              rows={4}
              onChange={(e) => {
                setPastedCsv(e.target.value);
                resetPreparedRun();
              }}
            />
            <label className="mono" htmlFor="resource-import-studio-pasted-csv-file-name">
              {t('platformImports.importSubmitPanel.pastedCsvFileName')}
            </label>
            <input
              id="resource-import-studio-pasted-csv-file-name"
              className="dt-inline-input"
              value={pastedCsvFileName}
              aria-label={t('platformImports.importSubmitPanel.pastedCsvFileName')}
              data-testid="resource-import-studio-pasted-csv-file-name"
              disabled={isBusy || Boolean(file)}
              placeholder={fill(t('platformImports.importSubmitPanel.pastedImportCsv'), {
                kind: String(kind),
              })}
              onChange={(e) => {
                setPastedCsvFileName(e.target.value);
                resetPreparedRun();
              }}
            />
          </>
        ) : null}
        {acceptedFormats.length === 0 ? (
          <>
            <label className="mono">{t('platformImports.importSubmitPanel.acceptedFormats')}</label>
            <StateView
              kind="error"
              title={t('platformImports.importSubmitPanel.importFormatsAreNot')}
              hint={fill(t('platformImports.importSubmitPanel.seedAcceptedFormatsOn'), {
                kind: String(kind),
              })}
            />
          </>
        ) : null}
        <label className="mono">{t('platformImports.importSubmitPanel.preparedRows')}</label>
        <div className="state__hint" data-testid="resource-import-studio-row-count">
          {preparedRows == null
            ? t('platformImports.importSubmitPanel.notPrepared')
            : fmtNumber(preparedRows)}
        </div>
        <label className="mono">{t('platformImports.importSubmitPanel.preparedRun')}</label>
        <div className="state__hint" data-testid="resource-import-studio-run">
          {runId
            ? fill(tCount('platformImports.importSubmitPanel.rows', preparedRows ?? 0), {
                runId: String(runId),
              })
            : t('platformImports.importSubmitPanel.noPreparedFileRun')}
        </div>
        <label className="mono">{t('platformImports.importSubmitPanel.validation')}</label>
        <div className="state__hint" data-testid="resource-import-studio-validation">
          {!prepared
            ? t('platformImports.importSubmitPanel.prepareAFileTo')
            : hasPreparedBlockingIssues
              ? tCount('platformImports.importSubmitPanel.blockedRowsStartIs', preparedBlockedCount ?? 0)
              : fill(tCount('platformImports.importSubmitPanel.readyRowsWarnings', preparedRows ?? 0), {
                  warnings: tCount(
                    'platformImports.importSubmitPanel.warningCount',
                    preparedWarningCount ?? 0,
                  ),
                })}
        </div>
        <label className="mono">{t('platformImports.importSubmitPanel.plan')}</label>
        <div className="state__hint" data-testid="resource-import-studio-plan">
          {!prepared
            ? t('platformImports.importSubmitPanel.noPreparedPlanYet')
            : fill(t('platformImports.importSubmitPanel.planCounts'), {
                create: fmtNumber(preparedWillCreate ?? 0),
                update: fmtNumber(preparedWillUpdate ?? 0),
                skip: fmtNumber(preparedWillSkip ?? 0),
                blocked: fmtNumber(preparedBlockedCount ?? 0),
              })}
        </div>
        <label className="mono">{t('platformImports.importSubmitPanel.mappingPreview')}</label>
        <div className="state__hint" data-testid="resource-import-studio-mapping-preview">
          {!prepared ? (
            t('platformImports.importSubmitPanel.prepareAFileTo2')
          ) : resolvedRules.length === 0 ? (
            t('platformImports.importSubmitPanel.noMappingRulesWere')
          ) : (
            <table className="dt__table" style={{ margin: 0 }}>
              <thead>
                <tr>
                  <th>{t('platformImports.importSubmitPanel.sourceColumn')}</th>
                  <th>{t('platformImports.importSubmitPanel.targetField')}</th>
                  <th>{t('platformImports.importSubmitPanel.status')}</th>
                  <th>{t('platformImports.importSubmitPanel.context')}</th>
                </tr>
              </thead>
              <tbody>
                {resolvedRules.slice(0, 12).map((rule) => (
                  <tr key={rule.key}>
                    <td className="mono">{rule.sourceColumn || '-'}</td>
                    <td className="mono">{rule.targetField || '-'}</td>
                    <td>
                      {rule.enabled
                        ? t('platformImports.importSubmitPanel.enabled')
                        : t('platformImports.importSubmitPanel.disabled')}
                    </td>
                    <td>{rule.note || '-'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        <label className="mono">{t('platformImports.importSubmitPanel.matchedProfile')}</label>
        <div className="state__hint" data-testid="resource-import-studio-profile-match">
          {matchedProfile ? (
            <span>
              <strong>
                {profileName(matchedProfile) || t('platformImports.importSubmitPanel.unnamedProfile')}
              </strong>
              {profileMeta(matchedProfile, t) ? ` · ${profileMeta(matchedProfile, t)}` : ''}
            </span>
          ) : prepared ? (
            t('platformImports.importSubmitPanel.noHeaderFingerprintMatch')
          ) : (
            t('platformImports.importSubmitPanel.prepareAFileTo3')
          )}
        </div>
        <label htmlFor={`${fieldId}-available-profiles`} className="mono">
          {t('platformImports.importSubmitPanel.availableProfiles')}
        </label>
        <select
          id={`${fieldId}-available-profiles`}
          className="dt-inline-input"
          value={selectedProfileId}
          aria-label={t('platformImports.importSubmitPanel.availableMappingProfile')}
          data-testid="resource-import-studio-profile-list"
          disabled={!prepared || availableProfiles.length === 0}
          onChange={(e) => {
            const nextId = e.target.value;
            const nextProfile = availableProfiles.find((profile) => profileId(profile) === nextId) ?? null;
            setSelectedProfileId(nextId);
            if (profileMode !== 'new') {
              setSaveProfileName(profileName(nextProfile) || fallbackProfileName(kind, t));
            }
          }}
        >
          {availableProfiles.length > 0 ? (
            availableProfiles.map((profile, index) => {
              const id = profileId(profile) || `profile-${index}`;
              return (
                <option key={id} value={profileId(profile)}>
                  {profileName(profile) || id}
                  {profileMeta(profile, t) ? ` · ${profileMeta(profile, t)}` : ''}
                </option>
              );
            })
          ) : (
            <option value="">{t('platformImports.importSubmitPanel.noReusableProfile')}</option>
          )}
        </select>
        <label htmlFor={`${fieldId}-profile-action`} className="mono">
          {t('platformImports.importSubmitPanel.profileAction')}
        </label>
        <select
          id={`${fieldId}-profile-action`}
          className="dt-inline-input"
          value={profileMode}
          data-testid="resource-import-studio-profile-action"
          disabled={!prepared}
          onChange={(e) => {
            const mode = e.target.value as ImportProfileMode;
            startMutation.reset();
            setProfileMode(mode);
            if (mode === 'new') {
              setSaveProfileName(fallbackProfileName(kind, t));
            } else if (mode === 'update') {
              setSaveProfileName(profileName(selectedProfile) || fallbackProfileName(kind, t));
            }
          }}
        >
          <option value="none">{t('platformImports.importSubmitPanel.startWithoutSavingProfile')}</option>
          <option value="new">{t('platformImports.importSubmitPanel.saveAsNewMapping')}</option>
          <option value="update" disabled={availableProfiles.length === 0}>
            {t('platformImports.importSubmitPanel.updateSelectedMappingProfile')}
          </option>
        </select>
        <label htmlFor={`${fieldId}-profile-name`} className="mono">
          {t('platformImports.importSubmitPanel.profileName')}
        </label>
        <input
          id={`${fieldId}-profile-name`}
          className="dt-inline-input"
          value={saveProfileName}
          data-testid="resource-import-studio-profile-name"
          disabled={!prepared || profileMode === 'none'}
          placeholder={t('platformImports.importSubmitPanel.requiredWhenSavingOr')}
          onChange={(e) => {
            startMutation.reset();
            setSaveProfileName(e.target.value);
          }}
        />
      </div>
      {prepared ? (
        <div
          className="state__hint"
          data-testid="resource-import-studio-diagnostics"
          style={{ marginTop: 12, display: 'grid', gap: 8 }}
        >
          {preparedUnresolvedTargets.length > 0 ? (
            <div data-testid="resource-import-studio-unresolved-targets">
              <strong>{t('platformImports.importSubmitPanel.unresolvedTargets')}</strong>{' '}
              {fmtList(preparedUnresolvedTargets)}
            </div>
          ) : null}
          {preparedBlockingDiagnostics.length > 0 ? (
            <div data-testid="resource-import-studio-blocking-diagnostics">
              <strong>{t('platformImports.importSubmitPanel.blockingIssues')}</strong>
              <ul style={{ margin: '6px 0 0 18px', padding: 0 }}>
                {preparedBlockingDiagnostics.slice(0, 6).map((diagnostic, index) => (
                  <li key={`blocking-${index}`}>{diagnosticText(diagnostic, index, t, fmtNumber)}</li>
                ))}
              </ul>
            </div>
          ) : null}
          {preparedWarningDiagnostics.length > 0 ? (
            <div data-testid="resource-import-studio-warning-diagnostics">
              <strong>{t('platformImports.importSubmitPanel.warnings')}</strong>
              <ul style={{ margin: '6px 0 0 18px', padding: 0 }}>
                {preparedWarningDiagnostics.slice(0, 6).map((diagnostic, index) => (
                  <li key={`warning-${index}`}>{diagnosticText(diagnostic, index, t, fmtNumber)}</li>
                ))}
              </ul>
            </div>
          ) : null}
          {!hasPreparedBlockingIssues && preparedWarningDiagnostics.length === 0 ? (
            <div data-testid="resource-import-studio-no-diagnostics">
              {t('platformImports.importSubmitPanel.validationFoundNoBlocking')}
            </div>
          ) : null}
        </div>
      ) : null}
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 14 }}>
        <Button
          label={t('platformImports.importSubmitPanel.cancel')}
          kind="ghost"
          disabled={isBusy}
          onClick={onClose}
        />
        <Button
          label={t('platformImports.importSubmitPanel.prepareFile')}
          iconName="upload"
          kind="ghost"
          capability={CAP.MAPPINGS_WRITE}
          disabled={!hasImportInput || isBusy || acceptedFormats.length === 0}
          onClick={prepareFile}
        />
        <Button
          label={t('platformImports.importSubmitPanel.startPreparedRun')}
          iconName="check"
          kind="primary"
          capabilities={[CAP.MAPPINGS_WRITE, ...(kind === 'shipments' ? [CAP.SHIPMENTS_WRITE] : [])]}
          disabled={!canStartPreparedRun}
          onClick={startPreparedRun}
        />
      </div>
    </div>
  );
}
