// account-export.ts: reads the account's data page by page and turns it into files.
import { tenant_export_page_v1 } from '@/lib/data-source/tenants';

export type ExportRow = Record<string, unknown>;

export const EXPORT_PAGE_SIZE = 500;

export class ExportCancelled extends Error {}

/** Reads every page of one dataset. Stops between pages when `signal` is aborted. */
export async function readDataset(
  dataset: string,
  signal: AbortSignal,
  onProgress: (rows: number) => void,
): Promise<ExportRow[]> {
  const rows: ExportRow[] = [];
  let after: string | null = null;
  for (;;) {
    if (signal.aborted) throw new ExportCancelled();
    const page = await tenant_export_page_v1(dataset, after, EXPORT_PAGE_SIZE);
    if (signal.aborted) throw new ExportCancelled();
    for (const row of page.rows) rows.push(row);
    onProgress(rows.length);
    if (!page.next) return rows;
    // A cursor that does not move would read the same page forever.
    if (page.next === after) throw new Error('export cursor did not advance');
    after = page.next;
  }
}

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const raw = typeof value === 'object' ? JSON.stringify(value) : String(value);
  // Stored text must not run as a formula when the file is opened. Numbers keep their sign.
  const text = typeof value === 'string' && /^\s*[=+\-@]|^[\t\r\n]/.test(raw) ? `'${raw}` : raw;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function rowsToCsv(rows: ExportRow[]): string {
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  return [columns, ...rows.map((row) => columns.map((column) => row[column]))]
    .map((cells) => cells.map(csvCell).join(','))
    .join('\r\n');
}

export function saveFile(name: string, content: string, type: 'text/csv' | 'application/json'): void {
  // The byte order mark makes Excel read Arabic text correctly; JSON must not have one.
  const body = type === 'text/csv' ? `\uFEFF${content}` : content;
  const url = URL.createObjectURL(new Blob([body], { type: `${type};charset=utf-8` }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}
