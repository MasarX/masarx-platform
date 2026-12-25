export type MoneyView = "cash" | "payouts" | "invoices";

export const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The tabs this person may open. These pages hold a client's or a sender's own money; staff use the finance pages. */
export function moneyViews(
  scopeType: string | null | undefined,
  can: (capability: string) => boolean,
): MoneyView[] {
  if (scopeType !== "client" && scopeType !== "sender") return [];
  return [
    ...(can("client_statements.read") ? (["cash", "payouts"] as const) : []),
    ...(can("client_invoices.read") ? (["invoices"] as const) : []),
  ];
}
