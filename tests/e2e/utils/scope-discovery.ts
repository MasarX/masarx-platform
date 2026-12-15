import { createE2EDatabasePool } from "./db";

export type ScopeLevel = {
  scopeType: string;
  ladderRank: number;
  description: string | null;
  isEnabled: boolean;
  entityTable: string | null;
  idColumn: string;
};

type ScopeLadderEdge = {
  parentScopeType: string;
  parentRank: number | null;
  childScopeType: string;
  childRank: number | null;
};

type ScopeLadder = {
  scopeTypes: string[];
  edges: ScopeLadderEdge[];
  resolverScopeTypes: string[];
};

export function findNonIncreasingScopeEdges(
  edges: readonly ScopeLadderEdge[],
): ScopeLadderEdge[] {
  return edges.filter(
    ({ parentRank, childRank }) =>
      parentRank === null || childRank === null || childRank <= parentRank,
  );
}

/**
 * Fetch the ranked, enabled scopes and the edges used by the scope resolver.
 */
export async function fetchScopeLadder(): Promise<ScopeLadder> {
  const { pool } = await createE2EDatabasePool("scope-ladder");
  try {
    const { rows } = await pool.query<ScopeLadder>(
      `SELECT ARRAY(
                SELECT scope_type
                  FROM public.scope_type_registry
                 WHERE is_enabled AND ladder_rank IS NOT NULL
                 ORDER BY ladder_rank, scope_type
              ) AS "scopeTypes",
              COALESCE((
                SELECT jsonb_agg(jsonb_build_object(
                         'parentScopeType', edge.parent_scope_type,
                         'parentRank', parent.ladder_rank,
                         'childScopeType', edge.child_scope_type,
                         'childRank', child.ladder_rank
                       ) ORDER BY edge.parent_scope_type, edge.child_scope_type)
                  FROM public.scope_ladder_edges edge
                  JOIN public.scope_type_registry parent ON parent.scope_type = edge.parent_scope_type
                  JOIN public.scope_type_registry child ON child.scope_type = edge.child_scope_type
                 WHERE edge.is_enabled
              ), '[]'::jsonb) AS edges,
              public.default_allowed_scopes_v1() AS "resolverScopeTypes"`,
    );
    const [ladder] = rows;
    if (!ladder) throw new Error("Expected a scope ladder snapshot from the registry");
    return ladder;
  } finally {
    await pool.end();
  }
}

/**
 * Fetch ALL scope types (including non-ladder entries).
 */
export async function fetchAllScopeTypes(): Promise<ScopeLevel[]> {
  const { pool } = await createE2EDatabasePool("scope-all");
  try {
    const res = await pool.query(
      `SELECT scope_type,
              COALESCE(ladder_rank, -1) AS ladder_rank,
              description,
              is_enabled,
              entity_table::text AS entity_table,
              id_column
         FROM scope_type_registry
        ORDER BY COALESCE(ladder_rank, 999999), scope_type`
    );
    return (res.rows ?? []).map((row: Record<string, unknown>) => ({
      scopeType: String(row.scope_type ?? "").trim(),
      ladderRank:
        typeof row.ladder_rank === "number" ? row.ladder_rank : -1,
      description:
        typeof row.description === "string" ? row.description : null,
      isEnabled: row.is_enabled !== false,
      entityTable:
        typeof row.entity_table === "string"
          ? row.entity_table.trim()
          : null,
      idColumn: String(row.id_column ?? "id").trim(),
    }));
  } finally {
    await pool.end();
  }
}
