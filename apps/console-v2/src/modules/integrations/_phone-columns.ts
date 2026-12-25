// _phone-columns.ts: on a phone, puts the columns an operator needs first, so they show without scrolling.

export function phoneColumns<C extends { key: string }>(
  columns: C[],
  isPhone: boolean,
  first: readonly string[],
): C[] {
  if (!isPhone) return columns;
  const lead = first.flatMap((key) => columns.filter((column) => column.key === key));
  return [...lead, ...columns.filter((column) => !first.includes(column.key))];
}
