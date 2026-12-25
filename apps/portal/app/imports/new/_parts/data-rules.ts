import {
  isTabularRuleConfigured,
  parseTabularTargetField,
  resolveImportReference,
  resolveTabularRuleMode,
  type ResourceImportDryRunSummary,
  type TabularImportFieldRule,
  type TabularImportRelatedNodeContract,
  type UiMe,
  type UiReadColumn,
  type UiReadResource,
} from "@masarx/api";

/** The matching step for any table: which fields it has, what fills each one, and who the rows belong to. */

export const OWNER_LEVELS = ["tenant", "client", "sender"] as const;
export type OwnerLevel = (typeof OWNER_LEVELS)[number];
export type Owner = Partial<Record<OwnerLevel, string>>;
type OwnerColumns = Partial<Record<string, unknown>> | null | undefined;

const text = (value: unknown) => String(value ?? "").trim();
export const ownerColumn = (columns: OwnerColumns, level: OwnerLevel) =>
  typeof columns?.[level] === "string" ? text(columns[level]) : "";

/** The person's own place always wins over a choice on the page; the server checks it again. */
export function resolveOwner(
  me: UiMe | null | undefined,
  resource: UiReadResource | null | undefined,
  picked: Owner,
): Owner {
  const type = text(me?.access_scope?.scope_type).toLowerCase();
  const id = text(me?.access_scope?.scope_id);
  const columns = resource?.scope_columns;
  const owner: Owner = { ...picked };
  if (
    ownerColumn(columns, "tenant") &&
    me?.org?.id &&
    (type !== "platform" || !owner.tenant)
  )
    owner.tenant = text(me.org.id);
  if (
    (type === "client" || type === "sender") &&
    ownerColumn(columns, type) &&
    id
  )
    owner[type] = id;
  return Object.fromEntries(
    Object.entries(owner).filter(([, value]) => text(value)),
  ) as Owner;
}

export function ownerLocked(
  me: UiMe | null | undefined,
  level: OwnerLevel,
): boolean {
  const type = text(me?.access_scope?.scope_type).toLowerCase();
  if (level === "tenant") return type !== "platform";
  if (level === "client") return type === "client" || type === "sender";
  return type === "sender";
}

export function pickOwner(
  current: Owner,
  level: OwnerLevel,
  value: string,
): Owner {
  const next = { ...current, [level]: value };
  OWNER_LEVELS.slice(OWNER_LEVELS.indexOf(level) + 1).forEach(
    (below) => delete next[below],
  );
  if (!value) delete next[level];
  return next;
}

/** Fields the chosen owner fills, so nobody has to match them. */
export function ownerTargets(
  columns: OwnerColumns,
  owner: Owner,
  prefix = "",
): string[] {
  const tenant = ownerColumn(columns, "tenant");
  const client = ownerColumn(columns, "client");
  const sender = ownerColumn(columns, "sender");
  return [
    tenant && (owner.tenant || owner.client || owner.sender) ? tenant : "",
    client && (owner.client || owner.sender) ? client : "",
    sender && owner.sender ? sender : "",
  ]
    .filter(Boolean)
    .map((key) => (prefix ? `${prefix}.${key}` : key));
}

export function cleanRules(
  rules: TabularImportFieldRule[],
): TabularImportFieldRule[] {
  const last = new Map<string, TabularImportFieldRule>();
  for (const rule of rules) {
    const target = text(rule.target_field);
    if (!target) continue;
    const mode = resolveTabularRuleMode(rule);
    if (mode === "source" && !text(rule.source_column)) {
      last.delete(target);
      continue;
    }
    last.set(target, {
      target_field: target,
      confidence: rule.confidence ?? null,
      source: rule.source ?? null,
      enabled: rule.enabled ?? true,
      value_mode: mode,
      ...(mode === "source"
        ? { source_column: text(rule.source_column) }
        : { source_column: null, fixed_value: rule.fixed_value }),
    });
  }
  return [...last.values()].sort((a, b) =>
    a.target_field.localeCompare(b.target_field),
  );
}

export type Fill =
  | { kind: "none" }
  | { kind: "column"; column: string }
  | { kind: "same"; value: string };

export function fillOf(rules: TabularImportFieldRule[], target: string): Fill {
  const rule = rules.find((entry) => entry.target_field === target);
  if (!rule || !isTabularRuleConfigured(rule)) return { kind: "none" };
  return resolveTabularRuleMode(rule) === "fixed"
    ? { kind: "same", value: text(rule.fixed_value) }
    : { kind: "column", column: text(rule.source_column) };
}

export function setFill(
  rules: TabularImportFieldRule[],
  target: string,
  fill: Fill,
): TabularImportFieldRule[] {
  const rest = rules.filter((rule) => rule.target_field !== target);
  if (fill.kind === "none") return cleanRules(rest);
  return cleanRules([
    ...rest,
    {
      target_field: target,
      confidence: 1,
      source: "manual_override",
      enabled: true,
      ...(fill.kind === "same"
        ? { value_mode: "fixed", source_column: null, fixed_value: fill.value }
        : { value_mode: "source", source_column: fill.column }),
    },
  ]);
}

const nodeOf = (target: string) => {
  const parsed = parseTabularTargetField(target);
  return parsed?.is_related ? (parsed.node_key ?? null) : null;
};

/** Other records made from the same row, such as a recipient, that are matched or were added. */
export function activeNodes(
  all: TabularImportRelatedNodeContract[],
  added: string[],
  rules: TabularImportFieldRule[],
  dryRun: ResourceImportDryRunSummary | null,
) {
  const keys = new Set([
    ...added,
    ...rules.map((rule) => nodeOf(rule.target_field)),
    ...(dryRun?.related_nodes ?? []).map((node) => node.node_key),
  ]);
  return all.filter((node) => keys.has(node.node_key));
}

export const withoutNode = (rules: TabularImportFieldRule[], node: string) =>
  rules.filter((rule) => nodeOf(rule.target_field) !== node);

/** The server's contract has the last word; the registry covers the time before the first check. */
export function mergeNodes(
  server: TabularImportRelatedNodeContract[] | null | undefined,
  registry: TabularImportRelatedNodeContract[],
) {
  const merged = new Map(registry.map((node) => [node.node_key, node]));
  for (const node of server ?? []) {
    if (!node?.node_key) continue;
    const known = merged.get(node.node_key);
    const given = Object.fromEntries(
      Object.entries(node).filter(
        ([, value]) => value !== null && value !== undefined,
      ),
    );
    merged.set(node.node_key, {
      ...known,
      ...given,
    } as TabularImportRelatedNodeContract);
  }
  return [...merged.values()];
}

const NEEDED_CODES = new Set([
  "required_field_missing",
  "required_target_unmapped",
  "target_unresolved",
  "related_required_field_missing",
]);

/** Fields the server asked for in the last check. */
export function neededByServer(
  dryRun: ResourceImportDryRunSummary | null,
): Set<string> {
  return new Set(
    [
      ...(dryRun?.unresolved_targets ?? []),
      ...(dryRun?.blocking_diagnostics ?? [])
        .filter((entry) => NEEDED_CODES.has(text(entry.code).toLowerCase()))
        .map((entry) => text(entry.fieldPath)),
    ].filter(Boolean),
  );
}

export type TargetField = {
  target: string;
  column: UiReadColumn;
  node: TabularImportRelatedNodeContract | null;
  required: boolean;
  byOwner: boolean;
};

export function targetFields(
  columns: UiReadColumn[],
  nodes: TabularImportRelatedNodeContract[],
  needed: Set<string>,
  ownerColumns: OwnerColumns,
  owner: Owner,
): TargetField[] {
  const own = new Set(ownerTargets(ownerColumns, owner));
  const fields: TargetField[] = columns.map((column) => ({
    target: column.key,
    column,
    node: null,
    required: Boolean(column.import?.required) || needed.has(column.key),
    byOwner: own.has(column.key),
  }));
  for (const node of nodes) {
    const nodeOwn = new Set(
      ownerTargets(node.scope_columns, owner, node.node_key),
    );
    for (const column of node.columns ?? []) {
      if (!column?.key) continue;
      const target = `${node.node_key}.${column.key}`;
      fields.push({
        target,
        column,
        node,
        required:
          (node.required_targets ?? []).includes(column.key) ||
          needed.has(target),
        byOwner: nodeOwn.has(target),
      });
    }
  }
  return fields;
}

export const unmatched = (
  fields: TargetField[],
  rules: TabularImportFieldRule[],
) =>
  fields.filter((field) => {
    if (!field.required || field.byOwner) return false;
    const fill = fillOf(rules, field.target);
    return fill.kind === "none" || (fill.kind === "same" && !fill.value);
  });

/** Narrows the choices of a linked record to the chosen owner, for example only this client's senders. */
export function referenceFilters(
  target: UiReadResource | null | undefined,
  resource: UiReadResource | null | undefined,
  owner: Owner,
  rules: TabularImportFieldRule[],
): Record<string, string> {
  const values: Record<string, string> = {};
  OWNER_LEVELS.forEach((level) => {
    const column = ownerColumn(resource?.scope_columns, level);
    if (column && owner[level]) values[column] = owner[level] as string;
  });
  rules.forEach((rule) => {
    const fill = fillOf(rules, rule.target_field);
    if (fill.kind === "same" && fill.value)
      values[rule.target_field] = fill.value;
  });
  return Object.fromEntries(
    Object.values(target?.scope_columns ?? {}).flatMap((column) => {
      const value = values[text(column)];
      return value ? [[text(column), value]] : [];
    }),
  );
}

export const linkedResource = (
  resources: UiReadResource[],
  column: UiReadColumn,
) => {
  const reference = resolveImportReference(column);
  return reference
    ? (resources.find((entry) => entry.key === reference.resource) ?? null)
    : null;
};
