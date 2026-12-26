// integration-rules.ts: read and save one structured setting for the intake, event and client update panels.
//
// `upsert_webhook_ingest_policy` and `upsert_tenant_domain_event_policy` live only in the `public`
// schema, which the browser cannot reach. The same settings rows are written through
// `ui_apply_settings_value_v1`, or `request_settings_change_v1` when the category needs approval.
// A setting is stored whole at each level, so every save starts from a fresh read and changes only
// what the person edited.
import { useMemo } from 'react';
import * as api from '@/lib/api';
import { CAP } from '@/lib/capabilities';
import {
  useApplySettingsValue,
  useProposeSettingsChange,
  useResolveSettings,
  useResourceList,
} from '@/lib/queries';
import { useCapability, useIdentity } from '@/lib/identity';

export type RuleRecord = Record<string, unknown>;

export const RULE_WRITE_CAPABILITIES: string[] = [CAP.SETTINGS_WRITE, CAP.SYSTEM_WRITE];

export function asRecord(value: unknown): RuleRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as RuleRecord) : {};
}

export function asText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** The server replaces protected values with this word when it returns a setting. */
export function hasHiddenValue(value: unknown): boolean {
  if (value === 'REDACTED') return true;
  if (Array.isArray(value)) return value.some(hasHiddenValue);
  return value && typeof value === 'object' ? Object.values(value).some(hasHiddenValue) : false;
}

/** A value the server hid would be saved as the word that hides it, so the save stops first. */
export class HiddenValueError extends Error {
  constructor() {
    super('The setting holds protected values that cannot be saved from here.');
    this.name = 'HiddenValueError';
  }
}

/** The write was accepted, but reading it back failed or returned another level's value. */
export class ReadbackError extends Error {
  constructor() {
    super('The change was sent, but the saved setting could not be read back.');
    this.name = 'ReadbackError';
  }
}

export type RuleSaveFailure = 'hidden' | 'readback' | 'denied' | 'refused';

export function ruleSaveFailure(error: unknown): RuleSaveFailure {
  if (error instanceof HiddenValueError) return 'hidden';
  if (error instanceof ReadbackError) return 'readback';
  const message = error instanceof Error ? error.message : '';
  return /permission|denied|not allowed|capability|forbidden/i.test(message) ? 'denied' : 'refused';
}

export interface RuleSaveResult {
  outcome: 'applied' | 'requested';
  /** The value read back after the save; null while a request waits for approval. */
  stored: RuleRecord | null;
}

export function useRuleSetting(
  category: string,
  level: 'tenant' | 'client' | 'source',
  id: string | null | undefined,
  enabled = true,
) {
  const { scope, currentTenantId } = useIdentity();
  const tenantId = scope.tenant?.id ?? currentTenantId() ?? null;
  const canReadSettings = useCapability(CAP.SETTINGS_READ);
  const context = useMemo(
    () => ({
      ...(tenantId ? { tenant: { id: tenantId } } : {}),
      ...(id ? { [level]: { id } } : {}),
    }),
    [tenantId, level, id],
  );
  const query = useResolveSettings(category, context, { enabled: enabled && Boolean(id) });
  const categories = useResourceList<RuleRecord>(
    'settings_category_registry',
    { page_size: 500, sort: { key: 'category', dir: 'asc' } },
    { enabled: enabled && canReadSettings },
  );
  const apply = useApplySettingsValue();
  const propose = useProposeSettingsChange();

  const row =
    categories.data?.rows.find((entry) => entry.category === category) ??
    (api.getSettingsCategories() as RuleRecord[]).find((entry) => entry.category === category);
  const needsApproval = Boolean(row?.approval_required ?? row?.side_effecting ?? false);

  async function save(
    edit: (current: RuleRecord, isOwn: boolean) => RuleRecord | Promise<RuleRecord>,
    reason: string,
  ): Promise<RuleSaveResult> {
    if (!id) throw new Error('The item to change is missing.');
    const fresh = await api.resolveSettings(category, context);
    const value = await edit(structuredClone(asRecord(fresh.value)), fresh.resolved_from === level);
    if (hasHiddenValue(value)) throw new HiddenValueError();
    const args = { category, scope: { [level]: { id } }, value, justification: reason };
    if (needsApproval) {
      await propose.mutateAsync(args);
      return { outcome: 'requested', stored: null };
    }
    await apply.mutateAsync(args);
    const readback = await api.resolveSettings(category, context).catch(() => null);
    if (readback?.resolved_from !== level) throw new ReadbackError();
    return { outcome: 'applied', stored: asRecord(readback.value) };
  }

  return {
    query,
    value: asRecord(query.data?.value),
    /** True when this item has its own value and does not follow the level above. */
    isOwn: query.data?.resolved_from === level,
    needsApproval,
    /** False until it is known whether a change needs approval. */
    ready: query.isSuccess && !categories.isLoading,
    saving: apply.isPending || propose.isPending,
    save,
  };
}

export interface WorkflowOption extends RuleRecord {
  id: string;
  name?: string | null;
  status?: string | null;
}

/** Active workflows to choose from. `available` is false when this person may not list them. */
export function useWorkflowOptions() {
  const available = useCapability(CAP.WORKFLOWS_READ);
  const query = useResourceList<WorkflowOption>(
    'workflow_templates',
    { page_size: 500, filter: { status: 'active' } },
    { enabled: available },
  );
  const options = useMemo(
    () => (query.data?.rows ?? []).filter((row) => row.id && (row.status ?? 'active') === 'active'),
    [query.data],
  );
  return { available, options, isLoading: available && query.isLoading, isError: query.isError };
}
