// clients.tsx — Operator-managed customer accounts (public.clients).
//
// Backend SSOT
//   • Table: public.clients (supabase/migrations/202510110002_configuration_core.sql, lines 66-97)
//   • RLS:   public.clients_select|insert|update|delete (202601022114_access_control_rls.sql, lines 91-159)
//            + RBAC capability gates (clients.read / clients.write) per
//              202601300360_rbac_clients_senders_write_gates_v1.sql.
//   • Status enum: lookup category `client_status` (active|suspended|terminated).
//                  Migration: 202601202320_lookup_column_contracts_and_enforcement.sql lines 78-80.
//   • SLA tier:    lookup category `sla_tier` (economy|standard|premium). Same migration, lines 170-172.
//
// Surface contract
//   • DataTable + drawer + modal — all overlays are local to this module via useDrawer/useModal.
//   • Capability gating uses the canonical capability strings (`clients.write`) so role gates are real;
//     the previous `customers.write` was not in registry.capabilities and silently locked all roles.
//   • Status changes funnel through explicit row actions: "Suspend" captures
//     `suspension_reason`, while "Reactivate" clears it through the canonical lifecycle RPC.
//   • Drawer surfaces every backed column we have today: name/code/slug/sla_tier/status,
//     account_manager_id, contract_start_date, contract_end_date, suspension_reason, settings_override.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ScopePill } from '@/components/ScopePill';
import { PageHeader } from '@/components/PageHeader';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { StateView } from '@/components/StateView';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { KvGrid, type KvRow } from '@/components/KvGrid';
import { useResource, useResourceList, useSuspendClient, useReactivateClient, useClientCreate, useClientUpdate } from '@/lib/queries';
import { useDrawer, useModal } from '@/hooks/useOverlay';
import { useLatestCallback } from '@/hooks/useLatestCallback';
import { pushToast } from '@/components/toastStore';
import { useIdentity, useCapability } from '@/lib/identity';
import { getLookups, lookupRow } from '@/lib/api';
import { CAP } from '@/lib/capabilities';
import { useConsoleNavigator } from '@/lib/useConsoleNavigator';
import { readUrlParam, useUrlSource } from '@/lib/url-params';
import { englishT, englishTCount, fill, useFmtList, useFmtNumber, useI18n, useT, useTCount, type Translate } from '@/lib/i18n';
import { formatPayloadCount, type TranslateCount } from '@/lib/payload-count';
import { contractState, useFmtDate } from './customer-dates';
import { ClientTaxNumber } from './ClientTaxNumber';
import { ViewTabs } from './view-tabs';
import { ClientApiKeys } from '@/modules/integrations/ClientApiKeys';
import { ClientStatusUpdates } from './ClientStatusUpdates';

// Phase G1 schema-drift fix: dropped fictional `code` column. Canonical key is
// `slug` (public.clients has no `code`). All references below were migrated to
// consume `slug` directly. See __audit__/SCHEMA-DRIFT/CUSTOMERS.md §1.
interface ClientRow extends Record<string, unknown> {
  id: string;
  organization_id?: string;
  name: string;
  slug?: string;
  sla_tier: string;
  status: string;
  account_manager_id?: string | null;
  contract_start_date?: string | null;
  contract_end_date?: string | null;
  suspension_reason?: string | null;
  settings_override?: Record<string, unknown> | null;
}

// W21: paired projection view `public.v_client_summary` (read-only).
// Mirrors the SQL view shape — additive context for the operator drawer
// (counters + derived booleans). No FE-only invented fields; every column
// has a canonical source. SSOT remains public.clients via the registry
// seam. See supabase/migrations/202604302000_v_client_summary.sql.
interface ClientSummaryRow extends Record<string, unknown> {
  client_id: string;
  sla_tier?: string;
  sender_count?: number;
  recipient_count?: number;
  active_shipments?: number;
  total_shipments?: number;
  last_shipment_at?: string | null;
  contract_active?: boolean;
  has_warehouse?: boolean;
}

interface NewClientDraft {
  name: string;
  slug: string;
  sla_tier: string;
}

interface SuspendDraft {
  reason: string;
}

// AGENTS.md §4 (SSOT): canonical key sourced from src/lib/capabilities.ts;
// the literal string `'clients.write'` is no longer hardcoded at module scope.
const WRITE_CAP = CAP.CLIENTS_WRITE;

function statusLookup() {
  return (getLookups('client_status') ?? []) as Array<{ value: string; label: string; tone?: string; is_default?: boolean }>;
}

function slaLookup() {
  return (getLookups('sla_tier') ?? []) as Array<{ value: string; label: string; tone?: string; is_default?: boolean }>;
}

// W26+ no-fallback: derive defaults strictly from canonical seed rows flagged
// `is_default: true` (lookup_values.metadata.is_default — see
// src/lib/seed-raw/lookups.js + paired migration 202605020100). Returns null
// when the seed is missing the canonical default row, surfacing the gap
// instead of silently masking it with a hardcoded literal.
function defaultSla(): string | null {
  return slaLookup().find((s) => s.is_default)?.value ?? null;
}

// W66-Catalog+Customers closure: derive the initial suspended-status value
// row-driven via `lookupRow('client_status', value)?.metadata?.lifecycle`
// instead of the previous order-dependent heuristic ("first lookup row whose
// value differs from active"). Mirrors `defaultOfferingStatusForLifecycle`
// in catalog/service-offerings.tsx — picks the canonical row carrying
// `metadata.lifecycle === 'suspended'`. Returns null when no row carries the
// canonical token so the surface fails loud (no silent default lifecycle).
// AGENTS.md §2 (ZERO HARDCODING) + §6 (row-driven by configuration).
function defaultClientStatusForLifecycle(lifecycle: string): string | null {
  for (const row of statusLookup()) {
    const meta = lookupRow('client_status', row.value)?.metadata as
      | { lifecycle?: string }
      | undefined;
    if (meta?.lifecycle === lifecycle) return row.value;
  }
  return null;
}

function defaultSuspendedStatus(): string | null {
  return defaultClientStatusForLifecycle('suspended');
}

function clientLifecycle(status: string | null | undefined): string | null {
  const meta = status
    ? lookupRow('client_status', status)?.metadata as { lifecycle?: string } | undefined
    : undefined;
  return meta?.lifecycle ?? null;
}

function canSuspendClient(row: ClientRow): boolean {
  return clientLifecycle(row.status) === 'active';
}

function canReactivateClient(row: ClientRow): boolean {
  return clientLifecycle(row.status) === 'suspended';
}

/** The live client list leaves out the SLA tier, which the paired summary carries. */
function withSummary(row: ClientRow, summary: ClientSummaryRow | undefined): ClientRow {
  return { ...row, sla_tier: row.sla_tier ?? summary?.sla_tier ?? '' };
}

type ClientView = 'all' | 'ending' | 'ended' | 'notActive';

function clientMatchesView(row: ClientRow, view: ClientView, timeZone: string): boolean {
  if (view === 'all') return true;
  if (view === 'notActive') return clientLifecycle(row.status) !== 'active';
  return contractState(row.contract_end_date, timeZone) === view;
}

/** Settings with a translated name; any other key falls back to its plain words. */
const SETTING_LABELS: Record<string, string> = {
  delivery_window_start: 'customerViews.clients.deliveryWindowStart',
  delivery_window_end: 'customerViews.clients.deliveryWindowEnd',
};

function humanizeSettingKey(key: string): string {
  return key
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (m) => m.toUpperCase());
}

function formatSummaryValue(value: unknown, t: Translate = englishT, tCount: TranslateCount = englishTCount): string {
  if (value == null || value === '') return t('customers.settings.notConfigured');
  if (typeof value === 'boolean') return value ? t('customers.settings.enabled') : t('customers.settings.disabled');
  if (typeof value === 'object') return formatPayloadCount(value, tCount);
  return String(value);
}

function clientMutationErrorMessage(err: unknown, t: Translate = englishT): string {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  const message = raw.trim();
  const lower = message.toLowerCase();
  if (
    lower.includes('clients_organization_id_slug_key')
    || (lower.includes('duplicate key') && lower.includes('slug'))
    || (lower.includes('slug') && lower.includes('already'))
  ) {
    return t('clients.error.duplicateSlug');
  }
  if (lower.includes('duplicate key')) {
    return t('clients.error.duplicate');
  }
  return message || t('clients.error.generic');
}

function objectSummaryRows(value: Record<string, unknown> | null | undefined, prefix: string, t: Translate = englishT, tCount: TranslateCount = englishTCount): KvRow[] {
  const entries = Object.entries(value ?? {});
  if (entries.length === 0) {
    return [{ key: `${prefix}-empty`, label: t('customers.field.status'), value: t('customers.settings.none'), editable: false }];
  }
  return entries.map(([key, val]) => ({
    key: `${prefix}-${key}`,
    label: SETTING_LABELS[key] ? t(SETTING_LABELS[key]) : humanizeSettingKey(key),
    value: formatSummaryValue(val, t, tCount),
    editable: false,
  }));
}

export function ClientsModule() {
  const { scope, currentTenantId } = useIdentity();
  const t = useT();
  const tCount = useTCount();
  const fmtNumber = useFmtNumber();
  const fmtList = useFmtList();
  const { timeZone } = useI18n();
  const fmtDate = useFmtDate();
  const [view, setView] = useState<ClientView>('all');
  const drawer = useDrawer();
  const modal = useModal();
  const go = useConsoleNavigator();
  const canRead = useCapability(CAP.CLIENTS_READ);
  // W56-A closure: FE capability gate for inline cell edits + drawer KvGrid
  // edits. Backend RLS still enforces `clients.write`; the FE check keeps the
  // surface consistent so users without write capability cannot trigger an
  // RLS-rejected mutation from the surface.
  const canWrite = useCapability(CAP.CLIENTS_WRITE);
  const tenantId = scope.tenant?.id ?? currentTenantId() ?? null;
  const tenantListOpts = useMemo(
    () => (tenantId ? { filter: { organization_id: tenantId } } : undefined),
    [tenantId],
  );
  const readQueryOptions = useMemo(() => ({ enabled: canRead }), [canRead]);

  const clientsQuery = useResourceList<ClientRow>('clients', tenantListOpts, readQueryOptions);
  // W21: consume canonical paired projection for derived context (sender/recipient
  // counts, active shipments, contract_active flag) on the operator drawer.
  const summaryQuery = useResourceList<ClientSummaryRow>('client_summary', tenantListOpts, readQueryOptions);
  const suspendMut = useSuspendClient();
  const reactivateMut = useReactivateClient();
  const createMut = useClientCreate();
  const updateMut = useClientUpdate();
  const openedFocusRef = useRef<string | null>(null);
  const [openClientId, setOpenClientId] = useState<string | null>(null);
  const [pendingCreatedClientId, setPendingCreatedClientId] = useState<string | null>(null);
  const openClientSignatureRef = useRef<string | null>(null);

  const { data, isLoading, error: clientsError } = clientsQuery;
  const { data: summaryData, error: summaryError } = summaryQuery;

  const summaryById = useMemo(
    () => new Map<string, ClientSummaryRow>((summaryData?.rows ?? []).map((s) => [s.client_id, s])),
    [summaryData],
  );

  const rows: ClientRow[] = useMemo(
    () => (data?.rows ?? []).map((row) => withSummary(row, summaryById.get(row.id))),
    [data?.rows, summaryById],
  );
  // Counts come from the paired summary, so the list shows them without opening each client.
  const listRows: ClientRow[] = useMemo(
    () =>
      rows.map((row) => {
        const summary = summaryById.get(row.id);
        return {
          ...row,
          sender_count: summary?.sender_count,
          recipient_count: summary?.recipient_count,
          active_shipments: summary?.active_shipments,
        };
      }),
    [rows, summaryById],
  );
  const viewRows = useMemo(
    () => listRows.filter((row) => clientMatchesView(row, view, timeZone)),
    [listRows, view, timeZone],
  );
  const viewTabs = (['all', 'ending', 'ended', 'notActive'] as const).map((id) => ({
    id,
    label: {
      all: t('customerViews.all'),
      ending: t('customerViews.clients.contractEnding'),
      ended: t('customerViews.clients.contractEnded'),
      notActive: t('customerViews.notActive'),
    }[id],
    count: listRows.filter((row) => clientMatchesView(row, id, timeZone)).length,
  }));
  const urlSource = useUrlSource();
  const focusParam = readUrlParam('focus', urlSource);
  const focusInRows = focusParam ? rows.some((row) => row.id === focusParam) : false;
  const focusedClientQuery = useResource<ClientRow>(
    'clients',
    focusParam && canRead && !focusInRows ? focusParam : undefined,
  );
  const focusedClientData = focusedClientQuery.data ?? null;
  const focusedClientAllowed =
    focusedClientData != null && (!tenantId || focusedClientData.organization_id === tenantId);
  const focusedClient = focusedClientAllowed && focusedClientData ? focusedClientData : null;
  const focusTarget = focusParam
    ? rows.find((row) => row.id === focusParam) ?? focusedClient
    : null;

  async function refetchClientForReadback(
    clientId: string,
    validate?: (row: ClientRow) => boolean,
  ): Promise<ClientRow> {
    const [clientResult, summaryResult] = await Promise.all([
      clientsQuery.refetch(),
      summaryQuery.refetch(),
    ]);
    const found = clientResult.data?.rows.find((row) => row.id === clientId);
    const refreshed = found
      && withSummary(found, summaryResult.data?.rows.find((row) => row.client_id === clientId));
    if (!refreshed || (validate && !validate(refreshed))) {
      throw new Error(t('clients.error.readback'));
    }
    return refreshed;
  }

  function clientFieldMatches(key: string, expected: unknown) {
    return (row: ClientRow) => {
      const actual = row[key];
      if (expected == null || expected === '') return actual == null || actual === '';
      return String(actual) === String(expected);
    };
  }

  const clientDrawerSignature = useCallback(
    (r: ClientRow): string => {
      const summary = summaryById.get(r.id);
      return JSON.stringify({
        id: r.id,
        name: r.name,
        slug: r.slug ?? null,
        status: r.status ?? null,
        sla_tier: r.sla_tier ?? null,
        suspension_reason: r.suspension_reason ?? null,
        account_manager_id: r.account_manager_id ?? null,
        contract_start_date: r.contract_start_date ?? null,
        contract_end_date: r.contract_end_date ?? null,
        settings_override: r.settings_override ?? null,
        summary_sender_count: summary?.sender_count ?? null,
        summary_recipient_count: summary?.recipient_count ?? null,
        summary_active_shipments: summary?.active_shipments ?? null,
        summary_total_shipments: summary?.total_shipments ?? null,
        summary_contract_active: summary?.contract_active ?? null,
        summary_has_warehouse: summary?.has_warehouse ?? null,
      });
    },
    [summaryById],
  );

  function openClientDrawer(r: ClientRow, options?: { track?: boolean }) {
    if (options?.track !== false) {
      setOpenClientId(r.id);
    }
    openClientSignatureRef.current = clientDrawerSignature(r);
    const summary = summaryById.get(r.id);
    const kvRows: KvRow[] = [
      { key: 'name', label: t('customers.field.name'), value: r.name, capability: WRITE_CAP },
      {
        key: 'slug',
        label: t('customers.field.slug'),
        value: r.slug ?? '—',
        mono: true,
        editable: false,
      },
      { key: 'sla_tier', label: t('customers.field.slaTier'), value: r.sla_tier, lookup: 'sla_tier', capability: WRITE_CAP },
      { key: 'status', label: t('customers.field.status'), value: r.status, lookup: 'client_status', editable: false },
      {
        key: 'suspension_reason',
        label: t('customers.field.suspensionReason'),
        value: r.suspension_reason ?? '—',
        editable: false,
      },
      {
        key: 'account_manager_id',
        label: t('clients.accountManager'),
        value: r.account_manager_id ? t('clients.assignedManager') : t('clients.unassigned'),
        editable: false,
      },
      { key: 'contract_start_date', label: t('clients.contractStart'), value: fmtDate(r.contract_start_date), editable: false },
      { key: 'contract_end_date', label: t('clients.contractEnd'), value: r.contract_end_date === undefined ? '—' : r.contract_end_date ? fmtDate(r.contract_end_date) : t('customerViews.clients.openEnded'), editable: false },
    ];

    drawer.open({
      title: r.name,
      size: 'lg',
      deepLink: `/customers/clients?focus=${r.id}`,
      onClose: () => {
        setOpenClientId(null);
        openClientSignatureRef.current = null;
      },
      body: (
        <div>
          {summary ? (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 10 }}>
              <Chip
                label={tCount('clients.chip.senders', summary.sender_count ?? 0)}
                kind="neutral"
                size="xs"
              />
              <Chip
                label={tCount('clients.chip.recipients', summary.recipient_count ?? 0)}
                kind="neutral"
                size="xs"
              />
              <Chip
                label={fill(tCount('customers.msg.shipmentsChip', summary.total_shipments ?? 0), { active: fmtNumber(summary.active_shipments ?? 0) })}
                kind="info"
                size="xs"
              />
              {summary.contract_active === false ? (
                <Chip label={t('clients.chip.contractInactive')} kind="warn" size="xs" />
              ) : null}
              {summary.has_warehouse ? (
                <Chip label={t('clients.chip.defaultWarehouse')} kind="neutral" size="xs" />
              ) : null}
            </div>
          ) : null}
          <KvGrid
            rows={kvRows}
            onEdit={async (key, value) => {
              try {
                if (key === 'status') {
                  pushToast(t('clients.statusUseActions'), 'warn');
                  return;
                }
                await updateMut.mutateAsync({
                  client_id: r.id,
                  [key]: value,
                } as { client_id: string } & Record<string, unknown>);
                await refetchClientForReadback(r.id, clientFieldMatches(key, value));
                pushToast(fill(t('customers.msg.saved'), { field: kvRows.find((row) => row.key === key)?.label ?? key }), 'good');
              } catch (err) {
                pushToast(clientMutationErrorMessage(err, t), 'danger');
              }
            }}
          />

          <ClientTaxNumber clientId={r.id} />

          <div className="section-eyebrow" style={{ marginTop: 12 }}>{t('clients.settings')}</div>
          <KvGrid rows={objectSummaryRows(r.settings_override, 'client-setting', t, tCount)} />

          <div className="section-eyebrow" style={{ marginTop: 12 }}>{t('customers.section.quickLinks')}</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', padding: '0 14px' }}>
            <Button label={t('customers.link.shipments')} iconName="package" kind="ghost" onClick={() => go(`/operate/shipments?client=${r.id}`)} />
            <Button label={t('customers.link.senders')} iconName="right" kind="ghost" onClick={() => go(`/customers/senders?client=${r.id}`)} />
            <Button label={t('customers.link.recipients')} iconName="user_in" kind="ghost" onClick={() => go(`/customers/recipients?client=${r.id}`)} />
            <Button label={t('customers.link.settlements')} iconName="wallet" kind="ghost" onClick={() => go(`/finance/settlements?client=${r.id}`)} />
            <Button label={t('customers.link.disputes')} iconName="alert" kind="ghost" onClick={() => go(`/finance/disputes?client=${r.id}`)} />
            <Button label={t('customers.link.ledger')} iconName="file" kind="ghost" onClick={() => go(`/finance/ledger?client=${r.id}`)} />
            <Button label={t('integrationRules.client.action')} iconName="refresh" kind="ghost" onClick={() => openStatusUpdates(r)} />
            <Button label={t('clientApiKeys.action')} iconName="key" kind="ghost" capability={CAP.API_GATEWAY_READ} onClick={() => openApiKeys(r)} />
          </div>
        </div>
      ),
    });
  }

  function openStatusUpdates(r: ClientRow) {
    drawer.close();
    modal.open({
      title: fill(t('integrationRules.client.title'), { name: r.name }),
      body: (
        <ClientStatusUpdates
          clientId={r.id}
          onDone={modal.close}
          onOpenHistory={() => go('/insights/decisions?category=webhook_routing')}
        />
      ),
    });
  }

  function openApiKeys(r: ClientRow) {
    drawer.close();
    modal.open({
      title: fill(t('clientApiKeys.title'), { name: r.name }),
      body: <ClientApiKeys clientId={r.id} />,
    });
  }

  const openClientDrawerStable = useLatestCallback(openClientDrawer);

  useEffect(() => {
    if (!focusParam) {
      openedFocusRef.current = null;
      return undefined;
    }
    if (openedFocusRef.current === focusParam) return undefined;
    if (!focusTarget) return undefined;
    const timer = window.setTimeout(() => {
      openClientDrawerStable(focusTarget);
      openedFocusRef.current = focusParam;
    }, 100);
    return () => window.clearTimeout(timer);
  }, [focusParam, focusTarget, openClientDrawerStable]);

  useEffect(() => {
    if (!drawer.isOpen || !openClientId) return;
    const refreshed =
      rows.find((row) => row.id === openClientId)
      ?? (focusedClient?.id === openClientId ? focusedClient : null);
    if (!refreshed) return;
    const nextSignature = clientDrawerSignature(refreshed);
    if (openClientSignatureRef.current === nextSignature) return;
    openClientSignatureRef.current = nextSignature;
    openClientDrawerStable(refreshed, { track: false });
  }, [drawer.isOpen, openClientId, rows, focusedClient, clientDrawerSignature, openClientDrawerStable]);

  useEffect(() => {
    if (!pendingCreatedClientId) return;
    const created = rows.find((row) => row.id === pendingCreatedClientId);
    if (!created) return;
    openClientDrawerStable(created);
    setPendingCreatedClientId(null);
  }, [pendingCreatedClientId, rows, openClientDrawerStable]);

  function openNewClient() {
    function NewClientForm() {
      // W26+ no-fallback: seed gap (no `is_default` row) is surfaced explicitly
      // via a StateView error instead of masking it with a hardcoded literal.
      // Form draft starts with empty string so the operator must pick a value
      // from the canonical lookup.
      const sla = defaultSla();
      const [draft, setDraft] = useState<NewClientDraft>({
        name: '',
        slug: '',
        sla_tier: sla ?? '',
      });
      const [formError, setFormError] = useState<string>('');
      function surfaceFormError(message: string, tone: 'warn' | 'danger' = 'danger') {
        setFormError(message);
        pushToast(message, tone);
      }
      return (
        <div>
          {sla === null ? (
            <StateView
              kind="error"
              hint={t('clients.error.defaultSlaMissing')}
            />
          ) : null}
          {formError ? (
            <StateView kind="error" hint={formError} />
          ) : null}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: '120px 1fr',
              gap: '8px',
              alignItems: 'center',
              padding: '0 4px',
            }}
          >
            <label className="mono" htmlFor="new-client-name">{t('customers.field.name')}</label>
            <input
              id="new-client-name"
              className="dt-inline-input"
              placeholder={t('clients.namePlaceholder')}
              value={draft.name}
              onChange={(e) => {
                setFormError('');
                setDraft((s) => ({ ...s, name: e.target.value }));
              }}
            />
            <label className="mono" htmlFor="new-client-slug">{t('customers.field.slug')}</label>
            <input
              id="new-client-slug"
              className="dt-inline-input"
              placeholder={t('clients.slugPlaceholder')}
              value={draft.slug}
              onChange={(e) => {
                setFormError('');
                setDraft((s) => ({ ...s, slug: e.target.value }));
              }}
            />
            <label className="mono" htmlFor="new-client-sla">{t('customers.field.slaTier')}</label>
            <select
              id="new-client-sla"
              className="dt-inline-input"
              value={draft.sla_tier}
              onChange={(e) => {
                setFormError('');
                setDraft((s) => ({ ...s, sla_tier: e.target.value }));
              }}
            >
              {slaLookup().map((opt) => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '14px' }}>
            <Button label={t('common.cancel')} kind="ghost" onClick={() => modal.close()} />
            <Button
              label={t('common.create')}
              kind="primary"
              capability={WRITE_CAP}
              onClick={async () => {
                if (!draft.name.trim()) {
                  surfaceFormError(t('customers.msg.nameRequired'), 'warn');
                  return;
                }
                if (!draft.slug.trim()) {
                  surfaceFormError(t('clients.error.slugRequired'), 'warn');
                  return;
                }
                try {
                  const res = await createMut.mutateAsync({
                    name: draft.name.trim(),
                    slug: draft.slug.trim().toLowerCase(),
                    sla_tier: draft.sla_tier,
                    ...(tenantId ? { organization_id: tenantId } : {}),
                  });
                  const createdId =
                    typeof res.client_id === 'string'
                      ? res.client_id
                      : typeof res.id === 'string'
                        ? res.id
                        : null;
                  if (!createdId) throw new Error(t('clients.error.createNoId'));
                  await refetchClientForReadback(
                    createdId,
                    (row) =>
                      row.name === draft.name.trim()
                      && row.slug === draft.slug.trim().toLowerCase()
                      && row.sla_tier === draft.sla_tier,
                  );
                  if (createdId) setPendingCreatedClientId(createdId);
                  modal.close();
                  pushToast(fill(t('clients.created'), { name: draft.name }), 'good');
                } catch (err) {
                  surfaceFormError(clientMutationErrorMessage(err, t));
                }
              }}
            />
          </div>
        </div>
      );
    }
    modal.open({ title: t('clients.newClient'), body: <NewClientForm /> });
  }

  function openSuspendClient(r: ClientRow) {
    function SuspendForm() {
      // W66-Catalog+Customers closure: derive the initial suspended target via
      // canonical `client_status.metadata.lifecycle === 'suspended'` row instead
      // of the order-dependent heuristic ("first row whose value differs from
      // active"). This makes the resolver robust against seed reordering /
      // additional active-equivalent rows. Mirrors the
      // `defaultOfferingStatusForLifecycle('terminal')` pattern in
      // catalog/service-offerings.tsx. AGENTS.md §2 + §6.
      const suspendedStatus = defaultSuspendedStatus();
      const [draft, setDraft] = useState<SuspendDraft>({ reason: '' });
      if (suspendedStatus == null) {
        return (
          <div>
            <StateView
              kind="error"
              title={t('clients.error.suspendedStatusMissing')}
              hint={t('clients.error.suspendedStatusHint')}
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '14px' }}>
              <Button label={t('customers.action.close')} kind="ghost" onClick={() => modal.close()} />
            </div>
          </div>
        );
      }
      return (
        <div>
          <p className="state__hint">
            {t('clients.suspendIntro')}
          </p>
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: '140px 1fr',
              gap: '8px',
              alignItems: 'center',
              padding: '0 4px',
              marginTop: 8,
            }}
          >
            <span className="mono">{t('clients.newStatus')}</span>
            <Chip label={lookupRow('client_status', suspendedStatus)?.label ?? suspendedStatus} kind="warn" size="xs" />
            <label className="mono" htmlFor="suspend-reason">{t('customers.field.reason')}</label>
            <input
              id="suspend-reason"
              className="dt-inline-input"
              placeholder={t('clients.reasonPlaceholder')}
              value={draft.reason}
              onChange={(e) => setDraft((s) => ({ ...s, reason: e.target.value }))}
            />
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '14px' }}>
            <Button label={t('common.cancel')} kind="ghost" onClick={() => modal.close()} />
            <Button
              label={t('common.confirm')}
              kind="danger"
              capability={WRITE_CAP}
              onClick={async () => {
                if (!draft.reason.trim()) {
                  pushToast(t('customers.msg.reasonRequired'), 'warn');
                  return;
                }
                try {
                  await suspendMut.mutateAsync({ client_id: r.id, reason: draft.reason });
                  modal.close();
                  pushToast(fill(t('clients.suspended'), { name: r.name }), 'info');
                } catch (err) {
                  pushToast(clientMutationErrorMessage(err, t), 'danger');
                }
              }}
            />
          </div>
        </div>
      );
    }
    modal.open({ title: fill(t('customers.msg.suspendTitle'), { name: r.name }), body: <SuspendForm /> });
  }

  const countColumn = (key: string, label: string): DataTableColumn<ClientRow> => ({
    key,
    label,
    align: 'right',
    sortable: true,
    filterable: false,
    render: (raw) => (raw == null ? '—' : <bdi>{fmtNumber(Number(raw))}</bdi>),
  });

  const columns: Array<DataTableColumn<ClientRow>> = [
    { key: 'name', label: t('customers.field.name'), sortable: true, filterable: true },
    // W56-A closure: inline editable columns gate on `canWrite` so users
    // without `clients.write` cannot trigger an RLS-rejected mutation from
    // the surface (FE parity with backend RBAC; reads stay unaffected).
    { key: 'sla_tier', label: t('customers.field.slaTier'), sortable: true, filterable: true, lookup: 'sla_tier', editable: canWrite },
    countColumn('active_shipments', t('customerViews.clients.activeShipments')),
    countColumn('sender_count', t('customerViews.clients.senders')),
    countColumn('recipient_count', t('customerViews.clients.recipients')),
    {
      key: 'contract_end_date',
      label: t('clients.contractEnd'),
      sortable: true,
      searchText: (row) => fmtDate(row.contract_end_date),
      render: (_raw, row) => {
        const end = row.contract_end_date;
        // Not every read returns the date; an unknown date is not an open-ended contract.
        if (end === undefined) return '—';
        if (!end) return <span style={{ color: 'var(--ink-3)' }}>{t('customerViews.clients.openEnded')}</span>;
        const state = contractState(end, timeZone);
        return (
          <>
            <bdi>{fmtDate(end)}</bdi>{' '}
            {state === 'ending' ? <Chip label={t('customerViews.clients.endsSoon')} kind="warn" size="xs" /> : null}
            {state === 'ended' ? <Chip label={t('customerViews.clients.ended')} kind="danger" size="xs" /> : null}
          </>
        );
      },
    },
    { key: 'status', label: t('customers.field.status'), sortable: true, filterable: true, lookup: 'client_status', editable: false },
    { key: 'slug', label: t('customers.field.slug'), mono: true, sortable: true, filterable: true, hidden: true },
  ];

  if (!canRead) {
    return (
      <div className="page">
        <PageHeader
          moduleKey="clients"
          titlePlain={t('clients.titlePlain')}
        />
        <StateView
          kind="denied"
          capability={CAP.CLIENTS_READ}
          hint={t('clients.denied')}
        />
      </div>
    );
  }

  return (
    <div className="page">
      <PageHeader
        moduleKey="clients"
        titlePlain={t('clients.titlePlain')}
        pills={[<ScopePill key="scope" scopeType="tenant" scopeId={scope.tenant?.id} />]}
        actions={[
          <Button
            key="new"
            label={t('clients.newClient')}
            iconName="plus"
            kind="primary"
            capability={WRITE_CAP}
            onClick={openNewClient}
          />,
        ]}
      />

      {clientsError ? (
        <StateView
          kind="error"
          title={t('clients.error.directory')}
          hint={(clientsError as Error).message}
        />
      ) : summaryError ? (
        <StateView
          kind="error"
          title={t('clients.error.summary')}
          hint={(summaryError as Error).message}
        />
      ) : isLoading ? (
        <StateView kind="loading" />
      ) : (
        <>
          <ViewTabs label={t('customerViews.clients.label')} tabs={viewTabs} value={view} onChange={setView} />
          <DataTable<ClientRow>
            columns={columns}
            rows={viewRows}
            emptyText={view === 'all' ? undefined : t('customerViews.empty')}
            viewKey="clients"
            entityKind="client"
            onRowClick={openClientDrawer}
            rowDeepLink={(r) => `/customers/clients?focus=${r.id}`}
            onCellEdit={async (row, key, val) => {
              // Block writes to enum columns that are not in the canonical lookup so we never persist
              // values like "disabled" that violate the client_status contract.
              if (key === 'status') {
                return {
                  ok: false,
                  error: t('clients.statusUseActions'),
                };
              }
              if (key === 'sla_tier') {
                const allowed = slaLookup().map((s) => s.value);
                if (!allowed.includes(String(val))) {
                  return { ok: false, error: fill(t('clients.error.invalidSla'), { list: fmtList(allowed) }) };
                }
              }
              // All other editable fields go through client_update_v1 (Wave 6).
              try {
                await updateMut.mutateAsync({
                  client_id: row.id,
                  [key]: val,
                } as { client_id: string } & Record<string, unknown>);
                await refetchClientForReadback(row.id, clientFieldMatches(key, val));
                return { ok: true };
              } catch (err) {
                return { ok: false, error: clientMutationErrorMessage(err, t) };
              }
            }}
            rowActions={[
              { label: t('customers.action.openDetail'), icon: 'eye', kind: 'primary', onClick: openClientDrawer },
              { label: t('customers.action.viewShipments'), icon: 'package', onClick: (r) => go(`/operate/shipments?client=${r.id}`) },
              { label: t('clients.action.viewSenders'), icon: 'right', onClick: (r) => go(`/customers/senders?client=${r.id}`) },
              { label: t('clients.action.viewRecipients'), icon: 'user_in', onClick: (r) => go(`/customers/recipients?client=${r.id}`) },
              { label: t('clients.action.viewSettlements'), icon: 'wallet', onClick: (r) => go(`/finance/settlements?client=${r.id}`) },
              { label: t('clients.action.viewDisputes'), icon: 'alert', onClick: (r) => go(`/finance/disputes?client=${r.id}`) },
              { label: t('clients.action.viewLedger'), icon: 'file', onClick: (r) => go(`/finance/ledger?client=${r.id}`) },
              { label: t('integrationRules.client.action'), icon: 'refresh', onClick: openStatusUpdates },
              {
                label: t('customers.action.reactivate'),
                icon: 'refresh',
                capability: WRITE_CAP,
                disabled: (r) => !canReactivateClient(r),
                disabledReason: t('clients.onlySuspended'),
                onClick: async (r) => {
                  try {
                    await reactivateMut.mutateAsync({ client_id: r.id });
                    pushToast(fill(t('customers.msg.reactivated'), { name: r.name }), 'good');
                  } catch (err) {
                    pushToast(clientMutationErrorMessage(err, t), 'danger');
                  }
                },
              },
              {
                label: t('customers.action.suspend'),
                icon: 'lock',
                kind: 'danger',
                capability: WRITE_CAP,
                disabled: (r) => !canSuspendClient(r),
                disabledReason: t('clients.onlyActive'),
                onClick: openSuspendClient,
              },
            ]}
            // W35e-1: removed the "Bulk SLA tier" pushToast-only orphan. There is
            // no canonical bulk-SLA RPC (`bulk_set_sla_tier_v1` /
            // `propose_settings_change_v1` do not exist in supabase/migrations/);
            // the only canonical mutation that touches `clients.sla_tier` is the
            // per-row `client_update_v1` (`supabase/migrations/202604301010_client_update_v1.sql`).
            // Per AGENTS.md "no defensive backwards-compat shims for hypothetical
            // future requirements", absent-affordance is the correct surface
            // when no canonical RPC backs the action. Closes REAUDIT3
            // CUSTOMERS.md P1-1.
          />
        </>
      )}

      {drawer.node}
      {modal.node}
    </div>
  );
}
