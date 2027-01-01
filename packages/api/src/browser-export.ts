import type { createUiClientFromSupabase } from "./ui-client";
import { createRpc } from "./rpc";

export type BrowserExportKind =
  | "table_visible_csv" | "table_selected_csv" | "table_excel" | "table_metrics_csv"
  | "ledger_csv" | "records_csv" | "import_errors_csv" | "import_excluded_csv"
  | "mapping_configs_json" | "mapping_report_json" | "workflow_logs_json";

/** One write per click. An ambiguous response must never release a file. */
export async function auditBrowserExport(
  client: Parameters<typeof createUiClientFromSupabase>[0],
  kind: BrowserExportKind,
): Promise<boolean> {
  const acknowledged = await createRpc(client)<unknown>(
    "request_browser_export_v1",
    { p_kind: kind },
    { retries: 0, timeoutMs: 15_000 },
  );
  return acknowledged === true;
}
