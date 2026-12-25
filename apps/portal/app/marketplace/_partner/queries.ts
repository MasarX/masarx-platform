"use client";

import { useQuery } from "@tanstack/react-query";
import { createUiClient } from "@masarx/api";
import { usePortal } from "../../_kit/client";
import { accepted, OPEN_DISPUTE, record, records, text, type Json } from "./records";

/** Lists that are searched by name are loaded whole, up to this many of the newest rows. */
export const LIST_CAP = 600;
const PAGE = 200;

export async function listAll(resource: string, filters: Record<string, string | string[]> = {}) {
  const client = createUiClient();
  const rules = Object.entries(filters).map(([key, value]) => ({ type: "rule", key, op: "eq", value }));
  const rows: Json[] = [];
  let total = 0;
  do {
    const page = await client.listResource(resource, rules.length ? { type: "group", op: "and", rules } : {}, PAGE, rows.length);
    const items = records(page.items);
    rows.push(...items);
    total = page.total ?? rows.length;
    if (items.length < PAGE) break;
  } while (rows.length < LIST_CAP);
  return { rows, capped: rows.length < total };
}

/** Names, titles and disputes only decorate a row; a person who may not read them still gets the row. */
const optional = <T,>(allowed: boolean, read: () => Promise<T>): Promise<T | null> =>
  allowed ? read().catch(() => null) : Promise.resolve(null);

export const unique = (values: unknown[]) => [...new Set(values.map(text).filter(Boolean))];

async function listByIds(resource: string, key: string, ids: string[]) {
  const chunks: string[][] = [];
  for (let start = 0; start < ids.length; start += PAGE) chunks.push(ids.slice(start, start + PAGE));
  return (await Promise.all(chunks.map((chunk) => listAll(resource, { [key]: chunk })))).flatMap((page) => page.rows);
}

/** Company names by organization, from what this person may read. */
export async function loadCompanyNames(ids: string[], own: { id: string; name: string | null } | null, can: (capability: string) => boolean) {
  const names = new Map<string, string>();
  if (own?.name) names.set(own.id, own.name);
  const missing = () => ids.filter((id) => !names.has(id));
  if (missing().length) {
    const partners = await optional(can("marketplace_participants.read"), () => listByIds("marketplace_participants", "organization_id", missing()));
    for (const partner of partners ?? []) names.set(text(partner.organization_id), text(partner.display_name) || text(partner.legal_name));
  }
  if (missing().length) {
    const pools = await optional(can("marketplace_requests.read"), () => accepted(createUiClient().marketplacePrivatePoolsWorkspace()));
    for (const row of records(record(pools).private_pools)) {
      if (row.requester_organization_name) names.set(text(row.requester_organization_id), text(row.requester_organization_name));
    }
  }
  return names;
}

export type ContractRow = Json & { name: string; company: string; disputed: boolean };

export function useContractDirectory(enabled = true) {
  const { can, organization } = usePortal();
  return useQuery({
    queryKey: ["marketplace-contracts", organization?.id],
    enabled,
    queryFn: async () => {
      const { rows, capped } = await listAll("marketplace_contracts");
      const companyOf = (row: Json) =>
        text(row.requester_organization_id) === organization?.id ? text(row.supplier_organization_id) : text(row.requester_organization_id);
      const [requests, names, disputes] = await Promise.all([
        optional(can("marketplace_requests.read"), () => listByIds("marketplace_requests", "id", unique(rows.map((row) => row.request_id)))),
        loadCompanyNames(unique(rows.map(companyOf)), organization, can),
        optional(can("disputes.read"), () => listAll("marketplace_disputes", { status: OPEN_DISPUTE })),
      ]);
      const titles = new Map((requests ?? []).map((request) => [request.id, text(request.title)]));
      const disputed = new Set((disputes?.rows ?? []).map((dispute) => dispute.contract_id));
      return {
        capped,
        disputesKnown: Boolean(disputes),
        rows: rows.map((row): ContractRow => ({
          ...row,
          name: titles.get(row.request_id) ?? "",
          company: names.get(companyOf(row)) ?? "",
          disputed: disputed.has(row.id),
        })),
      };
    },
  });
}

/** Payment rows carry no amount; it is read with the contract they belong to. */
export function useSettlementEvents(contractId: string) {
  return useQuery({
    queryKey: ["marketplace-settlement", contractId],
    enabled: Boolean(contractId),
    staleTime: 5 * 60_000,
    queryFn: async () => {
      const result = await accepted(createUiClient().marketplaceSettlementWorkspace({ contractId }));
      return records(record(result).finance_events);
    },
  });
}
