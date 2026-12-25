/**
 * One cell of a CSV export. Quoting does not stop spreadsheet programs from running formulas, so
 * formula-like text gets a leading apostrophe. Plain signed numbers stay numbers.
 */
export function csvCell(value: unknown): string {
  const text = value == null ? "" : String(value);
  const isSignedNumber = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text);
  const isFormula = /^[\s\u0000-\u001f]*[=+@-]/.test(text) || /^[\t\r\n]/.test(text);
  const safe = isFormula && !isSignedNumber ? `'${text}` : text;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function toCsvRow(values: readonly unknown[]): string {
  return values.map(csvCell).join(",");
}
