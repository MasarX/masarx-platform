export function isRoleUuid(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
}

export interface ActiveRoleAssignment {
  id: string;
  role_key: string;
  scope_node_id: string | null;
}

export function validRoleAssignments(rows: unknown): rows is ActiveRoleAssignment[] {
  return (
    Array.isArray(rows) &&
    rows.every(
      (row) =>
        isRoleUuid(row?.id) &&
        typeof row.role_key === 'string' &&
        row.role_key.trim() &&
        (row.scope_node_id === null || isRoleUuid(row.scope_node_id)),
    )
  );
}

export function inRoleWindow(row: Record<string, unknown>, now = Date.now()) {
  return (
    (row.effective_from == null || Date.parse(String(row.effective_from)) <= now) &&
    (row.effective_to == null || Date.parse(String(row.effective_to)) > now)
  );
}
