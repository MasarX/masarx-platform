"use client";

import { getUiDefaults } from "@masarx/config";
import { buildHref } from "@masarx/ui/client";
import { safeDownloadUrls } from "../../../../../packages/ui/src/url-guard";

type Batch = { urls?: string[]; errors?: { id: string; error: string }[] };

const isPdf = (bytes: Uint8Array) => String.fromCharCode(...bytes.subarray(0, 5)) === "%PDF-";

async function readFile(url: string) {
  const response = await fetch(url, { credentials: "omit", redirect: "error", signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error("label_file_unavailable");
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!isPdf(bytes)) throw new Error("label_file_not_pdf");
  return bytes;
}

/**
 * The chosen labels as one PDF, in the order they were chosen. Files come from the Portal download route, which
 * checks each one; `failed` counts the labels that could not be read, so a short file is never passed off as whole.
 */
export async function collectLabels(downloadPath: string, resource: "labels" | "label_jobs", ids: string[]): Promise<{ file: Blob | null; count: number; failed: number }> {
  const size = getUiDefaults().table.maxDownloadBatch;
  const files: Uint8Array[] = [];
  for (let start = 0; start < ids.length; start += size) {
    const chunk = ids.slice(start, start + size);
    const response = await fetch(buildHref(downloadPath, { resource, ids: chunk.join(",") }), {
      headers: { accept: "application/json", "x-request-id": crypto.randomUUID() },
      credentials: "include",
    });
    const batch = (await response.json().catch(() => ({}))) as Batch;
    if (!response.ok) throw Object.assign(new Error("label_download_refused"), { status: response.status });
    const urls = safeDownloadUrls(batch.urls ?? []);
    const read = await Promise.allSettled(urls.map(readFile));
    for (const entry of read) if (entry.status === "fulfilled") files.push(entry.value);
  }
  if (!files.length) return { file: null, count: 0, failed: ids.length };

  const { PDFDocument } = await import("pdf-lib");
  const merged = await PDFDocument.create();
  let count = 0;
  for (const bytes of files) {
    try {
      const source = await PDFDocument.load(bytes);
      for (const page of await merged.copyPages(source, source.getPageIndices())) merged.addPage(page);
      count += 1;
    } catch {
      // Counted as failed below.
    }
  }
  if (!count) return { file: null, count: 0, failed: ids.length };
  const bytes = await merged.save();
  return { file: new Blob([bytes as BlobPart], { type: "application/pdf" }), count, failed: ids.length - count };
}
