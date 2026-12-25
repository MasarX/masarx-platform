import { CONTACT_KINDS, contactHref, type ContactKind } from "../../_kit/support-contacts";

/** The server hides secrets with this word and refuses a change that still carries it. */
export const HIDDEN = "REDACTED";

const GROUPS: [string, RegExp][] = [
  ["labels", /^label|^renderer/],
  [
    "money",
    /^cod|cash|finance|billing|bank|settlement|pricing|currency|earnings|payout/,
  ],
  ["marketplace", /^marketplace|partner/],
  ["proof", /pod|dual_sign|device_sign|evidence/],
  ["tracking", /tracking|marketing/],
  ["messages", /^comm|campaign|notification|whatsapp|alert|template_routing/],
  [
    "driver",
    /^mobile|^driver|haptic|audio_cue|hijri|prayer|ramadan|numeral|sunlight|motion|priority_display|list_(filter|sort)|primary_module|^device|brand_hero|navigation_policy/,
  ],
  [
    "delivery",
    /deliver|dispatch|ndr|route|routing|pickup|address|geocod|zone|branch|warehouse|shipment|return|task|scan|schedule|basket|map_policy|fleet|vehicle|weekend/,
  ],
  [
    "connections",
    /webhook|provider|plugin|api_|outbound|integration|logestechs|automation|import/,
  ],
];
export const GROUP_ORDER = [
  "delivery",
  "money",
  "proof",
  "messages",
  "labels",
  "tracking",
  "marketplace",
  "driver",
  "connections",
  "system",
];

export function settingGroup(category: string) {
  return GROUPS.find(([, pattern]) => pattern.test(category))?.[0] ?? "system";
}

/** Support contacts always get their three rows, first, so the first one can be added without the code view. */
export function withContactRows(category: string, value: unknown): unknown {
  if (category !== "support_policy" || !isRecord(value)) return value;
  const { portal_contacts: saved, ...rest } = value;
  return {
    portal_contacts: {
      ...Object.fromEntries(CONTACT_KINDS.map((kind) => [kind, ""])),
      ...(isRecord(saved) ? saved : {}),
    },
    ...rest,
  };
}

/** The contacts that are filled in but cannot be opened as a link. */
export function badContacts(category: string, value: unknown): ContactKind[] {
  if (category !== "support_policy") return [];
  return CONTACT_KINDS.filter((kind) => {
    const entry = valueAt(value, ["portal_contacts", kind]);
    return entry !== undefined && !(typeof entry === "string" && !entry.trim()) && !contactHref(kind, entry);
  });
}

export type Path = (string | number)[];
export type SettingField = {
  path: Path;
  /** A list of plain values is edited as one value per line. Anything deeper stays in the code view. */
  kind: "switch" | "number" | "text" | "list" | "hidden" | "code";
  value: unknown;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

export function settingFields(value: unknown, path: Path = []): SettingField[] {
  if (isRecord(value)) {
    return Object.entries(value).flatMap(([key, entry]) =>
      path.length === 0 && key === "version"
        ? []
        : settingFields(entry, [...path, key]),
    );
  }
  if (path.length === 0) return [];
  if (value === HIDDEN) return [{ path, kind: "hidden", value }];
  if (typeof value === "boolean") return [{ path, kind: "switch", value }];
  if (typeof value === "number") return [{ path, kind: "number", value }];
  if (typeof value === "string") return [{ path, kind: "text", value }];
  if (
    Array.isArray(value) &&
    value.every((entry) => typeof entry === "string" && entry !== HIDDEN)
  )
    return [{ path, kind: "list", value }];
  return [{ path, kind: "code", value }];
}

export function valueAt(value: unknown, path: Path): unknown {
  return path.reduce<unknown>(
    (node, key) =>
      node && typeof node === "object"
        ? (node as Record<string | number, unknown>)[key]
        : undefined,
    value,
  );
}

export function withValue(value: unknown, path: Path, next: unknown): unknown {
  const [key, ...rest] = path;
  if (key === undefined) return next;
  const copy = Array.isArray(value)
    ? [...value]
    : { ...(value as Record<string, unknown>) };
  (copy as Record<string | number, unknown>)[key] = withValue(
    (copy as Record<string | number, unknown>)[key],
    rest,
    next,
  );
  return copy;
}

export function hasHidden(value: unknown): boolean {
  if (value === HIDDEN) return true;
  return (
    Boolean(value) &&
    typeof value === "object" &&
    Object.values(value as object).some(hasHidden)
  );
}

export type SettingChange = { path: Path; from: unknown; to: unknown };

/** Every single value that differs, including ones added or removed in the code view. */
export function settingChanges(
  before: unknown,
  after: unknown,
  path: Path = [],
): SettingChange[] {
  if (isRecord(before) && isRecord(after)) {
    return [
      ...new Set([...Object.keys(before), ...Object.keys(after)]),
    ].flatMap((key) => settingChanges(before[key], after[key], [...path, key]));
  }
  return JSON.stringify(before) === JSON.stringify(after)
    ? []
    : [{ path, from: before, to: after }];
}
