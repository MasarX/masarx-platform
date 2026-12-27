"use client";

import { useQuery } from "@tanstack/react-query";
import { createUiClient } from "@masarx/api";
import { usePortal, type Row } from "../../_kit/client";

/** The server gives at most this many rows at a time. */
const PAGE = 200;
const MOST = 1000;

type Answer = {
  ok?: boolean;
  total?: number;
  summary?: Row[];
  items?: Row[];
  error?: { code?: string } | null;
} | null;

/** Every row the person may see, newest first, up to 1,000, with totals the server worked out over all of them. */
export function useMoneyList(rpc: string, enabled: boolean) {
  const { scopeType, scopeId } = usePortal();
  return useQuery({
    queryKey: ["portal-money", rpc, scopeType, scopeId],
    enabled,
    queryFn: async () => {
      const ui = createUiClient();
      const rows: Row[] = [];
      let summary: Row[] = [];
      let total = 0;
      while (rows.length < MOST) {
        const answer = await ui.rpc<Answer>(rpc, {
          p_input: { limit: PAGE, offset: rows.length },
        });
        if (answer?.ok !== true) throw new Error("money_list_refused");
        const items = answer.items ?? [];
        if (!rows.length) summary = answer.summary ?? [];
        total = Number(answer.total ?? 0);
        rows.push(...items);
        if (items.length < PAGE || rows.length >= total) break;
      }
      return { rows, summary, cut: total > rows.length };
    },
  });
}

/** One statement or invoice; null when it is not there or belongs to someone else. */
export function useMoneyRecord(
  rpc: string,
  argument: string,
  id: string,
  field: "statement" | "invoice",
  enabled: boolean,
) {
  const { scopeType, scopeId } = usePortal();
  return useQuery({
    queryKey: ["portal-money", rpc, id, scopeType, scopeId],
    enabled,
    queryFn: async () => {
      const answer = await createUiClient().rpc<
        | (Record<string, unknown> & {
            ok?: boolean;
            error?: { code?: string };
          })
        | null
      >(rpc, { [argument]: id });
      if (answer?.ok === true) return answer[field] as Row;
      if (answer?.error?.code === `${field}_not_found`) return null;
      throw new Error("money_record_refused");
    },
  });
}
