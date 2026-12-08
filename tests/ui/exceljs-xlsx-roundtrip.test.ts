/** @jest-environment node */
import path from "node:path";
import { Readable } from "node:stream";
import { Blob as NodeBlob } from "node:buffer";
import * as ExcelJS from "exceljs";
import { buildExcelExportBlob, parseTabularFileBuffer } from "../../packages/ui/src/tabular-file";

// Real ExcelJS (no mocks) with synthetic rows: guards the exceljs transitive tree,
// including the unzipper override that the streaming reader depends on.
// Lives in the UI lane because packages/ui default-imports CommonJS modules (jszip),
// which needs that lane's esModuleInterop.
const header = ["Tracking Number", "الحالة", "Pieces"];
const rows = [["trk-0001", "قيد التوصيل", 2], ["trk-0002", "delivered", 1]];

const toArrayBuffer = (bytes: Uint8Array) => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;

async function writeWorkbook() {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Shipments");
  sheet.addRow(header);
  rows.forEach((row) => sheet.addRow(row));
  return new Uint8Array(await workbook.xlsx.writeBuffer());
}

beforeAll(() => {
  if (typeof globalThis.Blob === "undefined") globalThis.Blob = NodeBlob as unknown as typeof Blob;
});

test("exceljs resolves a patched unzipper (GHSA-2756-j7rr-9464 fixed in 0.12.5)", () => {
  const exceljsRoot = path.dirname(require.resolve("exceljs/package.json"));
  const { version } = require(require.resolve("unzipper/package.json", { paths: [exceljsRoot] })) as { version: string };
  const [major, minor, patch] = version.split(".").map(Number);
  expect(major > 0 || minor > 12 || (minor === 12 && patch >= 5)).toBe(true);
});

test("export blob round-trips through the in-memory xlsx load path", async () => {
  const blob = await buildExcelExportBlob({ header, rows, sheetName: "Shipments" });
  const parsed = await parseTabularFileBuffer(await blob.arrayBuffer(), "shipments.xlsx");
  expect(parsed).toMatchObject({ format: "xlsx", selectedSheet: "Shipments", workbookSheets: ["Shipments"], headers: header, totalRows: 2 });
  expect(parsed.rows).toEqual([
    { "Tracking Number": "trk-0001", "الحالة": "قيد التوصيل", Pieces: "2" },
    { "Tracking Number": "trk-0002", "الحالة": "delivered", Pieces: "1" },
  ]);
});

test("written workbook reads back with Workbook.xlsx.load", async () => {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(toArrayBuffer(await writeWorkbook()));
  const sheet = workbook.getWorksheet("Shipments");
  expect(sheet?.getRow(1).values).toEqual([undefined, ...header]);
  expect(sheet?.getRow(2).values).toEqual([undefined, ...rows[0]]);
  expect(sheet?.rowCount).toBe(3);
});

test("written workbook reads back with the unzipper-backed streaming reader", async () => {
  const reader = new ExcelJS.stream.xlsx.WorkbookReader(Readable.from([Buffer.from(await writeWorkbook())]), {
    sharedStrings: "cache", worksheets: "emit", hyperlinks: "ignore", styles: "ignore",
  });
  const read: unknown[][] = [];
  for await (const worksheet of reader) {
    for await (const row of worksheet) read.push((row.values as unknown[]).slice(1));
  }
  expect(read).toEqual([header, ...rows]);
});
