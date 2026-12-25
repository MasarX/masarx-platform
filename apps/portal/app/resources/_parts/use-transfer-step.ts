"use client";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient, type UiCommandDefinition } from "@masarx/api";
import { usePortal, type Row } from "../../_kit/client";

export type TransferStep = "send" | "pack" | "soon" | "leave";

/** The server opens one task a step: packing first and, up to a minute after that is finished, the scan at the door. */
export function transferStep(tasks: Row[]): TransferStep {
  if (!tasks.length) return "send";
  if (tasks.length > 1) return "leave";
  return tasks[0]!.completed_at ? "soon" : "pack";
}

/**
 * How far a planned transfer has come. The transfer itself says "draft" until it leaves, so its tasks tell whether it
 * was sent and is being packed. `null` when that cannot be known; then both actions stay on offer.
 */
export function useTransferStep(resourceKey: string, rows: Row[]) {
  const t = useTranslations("portal.transfers.step");
  const { can } = usePortal();
  const id = String(rows[0]?.id ?? "");
  const wanted = resourceKey === "warehouse_transfers" && rows.length === 1 && rows[0]!.status === "draft" && can("tasks.read");
  const tasks = useQuery({
    // Under "portal-record", so it is read again after every action.
    queryKey: ["portal-record", "transfer-tasks", id],
    enabled: wanted,
    refetchInterval: (query) => (query.state.data && transferStep(query.state.data) === "soon" ? 10_000 : false),
    queryFn: async () => (await createUiClient().listResource("tasks", { resource_id: id }, 20, 0, { key: "created_at", direction: "asc" })).items as Row[],
  });
  const step = wanted && tasks.data ? transferStep(tasks.data) : null;
  const packed: UiCommandDefinition | null = step === "pack" && can("tasks.complete")
    ? {
        key: "tasks.complete",
        label: t("packed"),
        execution: {
          rpc: "ui_execute_command_v1",
          type: "rpc",
          params: { handler: "task_transition", to_status: "completed" },
          confirm: { title: t("packedTitle"), description: t("packedText") },
        },
      }
    : null;
  return { step, packed, task: tasks.data?.[0] ?? null, waiting: wanted && tasks.isPending };
}
