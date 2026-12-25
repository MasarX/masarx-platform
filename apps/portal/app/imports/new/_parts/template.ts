import { SHIPMENT_FIELDS } from "./shipment-file";

/** An Excel file with the right headings. References and phones are text cells, so Excel keeps the first 0. */
export async function saveTemplate(fileName: string) {
  const excel = await import("exceljs");
  const Workbook = (excel.Workbook ?? (excel as { default?: typeof excel }).default?.Workbook) as typeof excel.Workbook;
  const workbook = new Workbook();
  const sheet = workbook.addWorksheet("shipments");
  sheet.columns = SHIPMENT_FIELDS.map((field) => ({
    header: field.key,
    key: field.key,
    width: Math.max(field.key.length + 4, 16),
    style: ["reference", "recipient_phone"].includes(field.key) ? { numFmt: "@" } : {},
  }));
  sheet.getRow(1).font = { bold: true };
  const bytes = await workbook.xlsx.writeBuffer();
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
