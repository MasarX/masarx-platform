"use client";

import { useTranslations } from "next-intl";
import type { createUiClient } from "@masarx/api";
import type { Tone } from "../../../_kit";
import type { Row } from "../../../_kit/client";

type Ui = ReturnType<typeof createUiClient>;

export const REQUESTS = "/help/requests";
export const text = (value: unknown) =>
  typeof value === "string" ? value.trim() : "";

/** The server lets only a client or a sender open a request about its own work; staff open cases in the Console. */
export const canAskSupport = (
  scopeType: string | null,
  can: (capability: string) => boolean,
) => (scopeType === "client" || scopeType === "sender") && can("support.write");

const TONES: Record<string, Tone> = {
  open: "info",
  in_progress: "warning",
  resolved: "success",
};
export const isOver = (status: unknown) =>
  ["resolved", "closed", "canceled", "cancelled"].includes(text(status));

/** The shipment a request is about: written on it when it was opened. */
export const trackingOf = (row: Row) =>
  text(row.tracking_number) ||
  text((row.metadata as Row | null | undefined)?.tracking_number);

export function useRequestWords() {
  const t = useTranslations("portal.requests");
  const status = (value: unknown) => {
    const key = text(value);
    return {
      label: t.has(`status.${key}`)
        ? t(`status.${key}`)
        : key.replace(/_/g, " "),
      tone: TONES[key] ?? ("neutral" as Tone),
    };
  };
  const name = (row: Row) => {
    const type = text(row.request_type_key);
    return (
      text(row.subject) ||
      (type && t.has(`types.${type}`) ? t(`types.${type}`) : t("untitled"))
    );
  };
  return { status, name };
}

/** The server answers with at most 200 rows a page, oldest first. */
export async function readMessages(ui: Ui, caseId: string): Promise<Row[]> {
  const rows: Row[] = [];
  for (;;) {
    const page = await ui.listResource(
      "support_messages",
      { support_case_id: caseId },
      100,
      rows.length,
      { key: "created_at", direction: "asc" },
    );
    rows.push(...(page.items as Row[]));
    if (!page.items.length || rows.length >= (page.total ?? 0)) return rows;
  }
}

/** Sending has no idempotency key, so after an unclear answer the conversation itself says whether the message arrived. */
export async function sendMessage(
  ui: Ui,
  {
    caseId,
    body,
    inbound,
    known,
  }: { caseId: string; body: string; inbound: boolean; known: number },
) {
  const direction = inbound ? "inbound" : "outbound";
  try {
    await ui.rpc("send_support_message_v1", {
      p_args: { support_case_id: caseId, direction, channel: "in_app", body },
    });
  } catch (cause) {
    const now = await readMessages(ui, caseId).catch(() => null);
    if (
      !now
        ?.slice(known)
        .some((row) => row.direction === direction && text(row.body) === body)
    )
      throw cause;
  }
}
