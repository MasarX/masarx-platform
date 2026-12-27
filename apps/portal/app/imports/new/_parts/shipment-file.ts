import type {
  MappingDiagnostic,
  ResourceImportDryRunSummary,
  TabularImportFieldRule,
} from "@masarx/api";

/** The shipment file a sender uploads: its headings, how they are recognised, and which rows need fixing. */

export type FileRow = Record<string, unknown>;
export type FileField = {
  key: string;
  target: string;
  also: string[];
  required?: boolean;
  names: string[];
};

/** Headings of the template, in order. `names` are other headings people use for the same column. */
export const SHIPMENT_FIELDS: FileField[] = [
  {
    key: "reference",
    target: "client_reference_number",
    also: [],
    names: [
      "client reference number",
      "client ref",
      "order",
      "order number",
      "order no",
      "order id",
      "المرجع",
      "رقم المرجع",
      "رقم الطلب",
      "الطلب",
    ],
  },
  {
    key: "recipient_name",
    target: "recipient.name",
    also: [],
    required: true,
    names: [
      "name",
      "recipient",
      "customer",
      "customer name",
      "full name",
      "الاسم",
      "اسم المستلم",
      "اسم العميل",
      "المستلم",
      "العميل",
    ],
  },
  {
    key: "recipient_phone",
    target: "recipient.phone_number",
    also: [],
    required: true,
    names: [
      "phone",
      "phone no",
      "phone number",
      "mobile",
      "mobile number",
      "customer phone",
      "customer mobile",
      "recipient mobile",
      "الجوال",
      "رقم الجوال",
      "جوال المستلم",
      "جوال العميل",
      "الهاتف",
      "رقم الهاتف",
    ],
  },
  {
    key: "recipient_email",
    target: "recipient.email",
    also: [],
    names: [
      "email",
      "customer email",
      "البريد الإلكتروني",
      "البريد",
      "الإيميل",
    ],
  },
  {
    key: "destination_line1",
    target: "destination_address.raw_input",
    also: ["destination_address.normalized_line1"],
    required: true,
    names: [
      "address",
      "address line 1",
      "address1",
      "line1",
      "street",
      "destination address",
      "shipping address",
      "delivery address",
      "العنوان",
      "عنوان التوصيل",
      "الشارع",
    ],
  },
  {
    key: "destination_city",
    target: "destination_address.city",
    also: [],
    required: true,
    names: [
      "city",
      "ship city",
      "shipping city",
      "customer city",
      "المدينة",
      "مدينة المستلم",
    ],
  },
  {
    key: "destination_district",
    target: "destination_address.district",
    also: [],
    names: ["district", "neighborhood", "neighbourhood", "الحي"],
  },
  {
    key: "cod_amount",
    target: "cod_amount",
    also: [],
    names: [
      "cod",
      "cod total",
      "cash on delivery",
      "cash to collect",
      "المبلغ للتحصيل",
      "مبلغ التحصيل",
      "الدفع عند الاستلام",
    ],
  },
  {
    key: "cod_currency",
    target: "cod_currency",
    also: [],
    names: ["currency", "العملة"],
  },
  {
    key: "service_type",
    target: "service_type",
    also: [],
    names: ["service", "نوع الخدمة", "الخدمة"],
  },
  {
    key: "box_count",
    target: "box_count",
    also: [],
    names: ["boxes", "pieces", "عدد الصناديق", "عدد القطع", "عدد الطرود"],
  },
  {
    key: "special_instructions",
    target: "special_instructions",
    also: [],
    names: [
      "instructions",
      "notes",
      "delivery notes",
      "تعليمات",
      "تعليمات التوصيل",
      "ملاحظات",
    ],
  },
];

const FIELD = new Map(SHIPMENT_FIELDS.map((field) => [field.key, field]));
export const shipmentField = (key: string) => FIELD.get(key) as FileField;

/** Same heading written another way: case, spaces, punctuation and common Arabic letter forms do not matter. */
export function headingKey(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0640]/g, "")
    .replace(/[أإآ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/[^\p{L}\p{N}]+/gu, "_")
    .replace(/^_+|_+$/g, "");
}

/** Which heading of the file fills each field. A heading is used once, the template's own names win. */
export function matchHeadings(headings: string[]): Record<string, string> {
  const left = new Map(
    headings.map((heading) => [headingKey(heading), heading]),
  );
  const matched: Record<string, string> = {};
  const take = (field: FileField, names: string[]) => {
    if (matched[field.key]) return;
    const name = names.map(headingKey).find((entry) => left.has(entry));
    if (!name) return;
    matched[field.key] = left.get(name) as string;
    left.delete(name);
  };
  SHIPMENT_FIELDS.forEach((field) => take(field, [field.key]));
  SHIPMENT_FIELDS.forEach((field) => take(field, field.names));
  return matched;
}

export const missingFields = (matched: Record<string, string>) =>
  SHIPMENT_FIELDS.filter((field) => field.required && !matched[field.key]);

export function toRules(
  matched: Record<string, string>,
): TabularImportFieldRule[] {
  return SHIPMENT_FIELDS.filter((field) => matched[field.key]).map((field) => ({
    source_column: matched[field.key],
    target_field: field.target,
    source: "manual_override",
    confidence: 1,
    enabled: true,
  }));
}

/** Corrections typed on the page: file row (from 1) to field key to new value. */
export type Fixes = Record<number, Record<string, string>>;

/** Keep file row numbers that are not in the rejected set in one linear pass. */
export function keepImportRows(
  rowNumbers: readonly number[],
  rejectedRows: readonly number[],
): number[] {
  const rejected = new Set(rejectedRows);
  return rowNumbers.filter((row) => !rejected.has(row));
}

export function toRowOverrides(
  fixes: Fixes,
): Record<string, Record<string, string>> {
  return Object.fromEntries(
    Object.entries(fixes).map(([row, values]) => [
      row,
      Object.fromEntries(
        Object.entries(values).map(([key, value]) => [
          shipmentField(key).target,
          value,
        ]),
      ),
    ]),
  );
}

const text = (value: unknown) => String(value ?? "").trim();

export function cellValue(
  row: FileRow | undefined,
  fix: Record<string, string> | undefined,
  matched: Record<string, string>,
  key: string,
): string {
  return fix?.[key] ?? text(row?.[matched[key] ?? ""]);
}

/** `field` is one of SHIPMENT_FIELDS here, or the target itself for other tables. */
export type Issue = {
  code: string;
  field: string | null;
  message?: string | null;
};

const asDigits = (value: string) =>
  value
    .replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (digit) => String(digit.charCodeAt(0) - 0x06f0));

/** Excel drops the first 0 of a phone number kept as a number. */
export const lostZero = (phone: string) =>
  /^[1-9]\d{7,8}$/.test(asDigits(phone).replace(/[ ().-]/g, ""));

function phoneOk(value: string) {
  const phone = asDigits(value);
  const digits = phone.replace(/\D/g, "");
  if (
    !/^\+?[0-9 ().-]+$/.test(phone) ||
    digits.length < 8 ||
    digits.length > 15
  )
    return false;
  return phone.startsWith("+") || digits.startsWith("0") || digits.length > 10;
}

/** The checks the server makes on every row that need no server data. The server's answer always wins. */
export function checkValue(
  key: string,
  value: string,
  services: string[] = [],
): string | null {
  switch (key) {
    case "recipient_name":
      return !value
        ? "recipient_name_required"
        : value.length > 120
          ? "recipient_name_too_long"
          : null;
    case "recipient_phone":
      return !value
        ? "recipient_phone_required"
        : phoneOk(value)
          ? null
          : "recipient_phone_invalid";
    case "recipient_email":
      return value && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value)
        ? "recipient_email_invalid"
        : null;
    case "destination_line1":
      return value ? null : "destination_line1_required";
    case "destination_city":
      return value ? null : "destination_city_required";
    case "cod_amount": {
      if (!value || /^0+(\.0+)?$/.test(value)) return null;
      if (!/^\d{1,12}(\.\d{1,6})?$/.test(value)) return "cod_amount_invalid";
      return Number(value) > 100000 ? "cod_amount_too_large" : null;
    }
    case "service_type":
      return value &&
        services.length &&
        !services.some((service) => headingKey(service) === headingKey(value))
        ? "lookup_value_invalid"
        : null;
    case "box_count":
      return value && !/^\d+$/.test(value) ? "integer_parse_failed" : null;
    case "reference":
      return value.length > 120 ? "shipment_create_input_too_long" : null;
    default:
      return null;
  }
}

/** Every row's own problems, plus references used twice in the file. */
export function checkRows(
  rows: FileRow[],
  matched: Record<string, string>,
  fixes: Fixes,
  services: string[] = [],
): Map<number, Issue[]> {
  const found = new Map<number, Issue[]>();
  const seen = new Set<string>();
  rows.forEach((row, index) => {
    const number = index + 1;
    const issues = SHIPMENT_FIELDS.flatMap((field) => {
      const code = checkValue(
        field.key,
        cellValue(row, fixes[number], matched, field.key),
        services,
      );
      return code ? [{ code, field: field.key }] : [];
    });
    const reference = cellValue(
      row,
      fixes[number],
      matched,
      "reference",
    ).toLowerCase();
    if (reference && seen.has(reference))
      issues.push({ code: "duplicate_identity_in_file", field: "reference" });
    if (reference) seen.add(reference);
    if (issues.length) found.set(number, issues);
  });
  return found;
}

const CODE_FIELDS: Record<string, string> = {
  recipient_name_required: "recipient_name",
  recipient_name_too_long: "recipient_name",
  recipient_phone_required: "recipient_phone",
  recipient_phone_invalid: "recipient_phone",
  recipient_email_invalid: "recipient_email",
  cod_amount_invalid: "cod_amount",
  cod_amount_too_large: "cod_amount",
  cod_currency_invalid: "cod_currency",
  client_reference_in_use: "reference",
  duplicate_identity_in_file: "reference",
  shipment_create_input_too_long: "reference",
};

export function fieldOfTarget(
  target: string | null | undefined,
): string | null {
  const name = text(target);
  return (
    SHIPMENT_FIELDS.find(
      (field) => field.target === name || field.also.includes(name),
    )?.key ?? null
  );
}

const shipmentIssue = (diagnostic: MappingDiagnostic): Issue => {
  const code = text(diagnostic.code) || "unknown";
  return {
    code,
    field: CODE_FIELDS[code] ?? fieldOfTarget(diagnostic.fieldPath),
  };
};

/**
 * Rows the server refused, by file row. The server lists rows only up to the 25th and names some later ones in its
 * messages, so the rest are found with the same checks here; `unnamed` counts what is still not pinned to a row.
 */
export function rowIssues(
  dryRun: ResourceImportDryRunSummary,
  own: Map<number, Issue[]>,
  issueOf: (diagnostic: MappingDiagnostic) => Issue = shipmentIssue,
): { rows: Map<number, Issue[]>; unnamed: number } {
  const blocked = dryRun.blocked_count ?? 0;
  const rows = new Map<number, Issue[]>();
  if (!blocked) return { rows, unnamed: 0 };
  const add = (number: number, issue: Issue) => {
    const list = rows.get(number) ?? [];
    if (
      !list.some(
        (entry) => entry.code === issue.code && entry.field === issue.field,
      )
    )
      rows.set(number, [...list, issue]);
  };
  const shown = dryRun.rows ?? [];
  const lastShown = shown.reduce(
    (last, row) => Math.max(last, row.row_number),
    0,
  );
  for (const row of shown) {
    if (row.action !== "block") continue;
    const all = [
      ...(row.diagnostics ?? []),
      ...(row.related_nodes ?? []).flatMap((node) => node.diagnostics ?? []),
    ].filter((entry) => entry.blocking);
    if (!all.length) add(row.row_number, { code: "unknown", field: null });
    all.forEach((entry) => add(row.row_number, issueOf(entry)));
  }
  for (const entry of dryRun.blocking_diagnostics ?? []) {
    const number = Number(/\brow (\d+)\b/i.exec(entry.message ?? "")?.[1]);
    if (number > lastShown) add(number, issueOf(entry));
  }
  for (const [number, issues] of own) {
    // A row the server already refused may have more to fix than the first thing it reported.
    if (rows.has(number))
      issues.forEach(
        (issue) =>
          rows.get(number)!.some((entry) => entry.field === issue.field) ||
          add(number, issue),
      );
    else if (number > lastShown && rows.size < blocked)
      issues.forEach((issue) => add(number, issue));
  }
  return {
    rows: new Map([...rows].sort(([a], [b]) => a - b)),
    unnamed: Math.max(blocked - rows.size, 0),
  };
}

/** Exactly what the file said: the server reads this file again, so nothing is escaped for a spreadsheet. */
export function buildFile(
  headings: string[],
  rows: FileRow[],
  name: string,
): File {
  const cell = (value: unknown) => {
    const raw = String(value ?? "");
    return /[",\r\n]/.test(raw) ? `"${raw.replace(/"/g, '""')}"` : raw;
  };
  const lines = [
    headings,
    ...rows.map((row) => headings.map((heading) => row[heading])),
  ].map((row) => row.map(cell).join(","));
  return new File(
    [lines.join("\r\n")],
    `${name.replace(/\.(csv|xlsx)$/i, "")}.csv`,
    { type: "text/csv" },
  );
}

/** For a person to open: cells a spreadsheet would run as a formula become text, phone numbers stay as they are. */
export function saveCsv(name: string, table: unknown[][]) {
  const cell = (value: unknown) => {
    const raw = String(value ?? "");
    const safe =
      /^[=+\-@\t\r]/.test(raw) && !/^\+?[\d ().]+$/.test(raw) ? `'${raw}` : raw;
    return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  const url = URL.createObjectURL(
    new Blob(
      ["\ufeff", table.map((row) => row.map(cell).join(",")).join("\r\n")],
      { type: "text/csv;charset=utf-8" },
    ),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
