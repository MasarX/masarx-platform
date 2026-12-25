import {
  matrixToTabularData,
  resolveWorkbookWorksheet,
  worksheetToTabularPreview,
} from "../../../../../../packages/api/src/tabular-import";
import { parseTabularFileWithWorker } from "../../../../../../packages/ui/src/resource-import/tabular-file-parser-worker-client";
import {
  parseBoundedCsv,
  TABULAR_LIMITS,
} from "../../../../../../packages/ui/src/resource-import/tabular-file-limits";
import type { ParsedTabularFile } from "../../../../../../packages/ui/src/tabular-file";
import type { FileRow } from "./shipment-file";

export type ReadFile = ParsedTabularFile & { all: FileRow[] };

/** Reads and limits the file in a worker, then keeps every row, in the server's order, so problems can be shown by row. */
export async function readWholeFile(
  file: File,
  sheet: string | null,
  signal: AbortSignal,
): Promise<ReadFile> {
  const parsed = await parseTabularFileWithWorker(file, sheet, signal);
  if (parsed.rows.length >= parsed.totalRows)
    return { ...parsed, all: parsed.rows };
  const buffer = await file.arrayBuffer();
  if (parsed.format === "csv")
    return {
      ...parsed,
      all: matrixToTabularData(await parseBoundedCsv(buffer)).rows,
    };
  const excel = await import("exceljs");
  const Workbook = excel.Workbook ?? excel.default.Workbook;
  const workbook = new Workbook();
  await workbook.xlsx.load(buffer);
  const worksheet = resolveWorkbookWorksheet(
    workbook as never,
    parsed.selectedSheet,
  );
  return {
    ...parsed,
    all: worksheetToTabularPreview(worksheet as never, TABULAR_LIMITS.rows)
      .rows,
  };
}
