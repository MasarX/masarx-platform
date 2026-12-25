import type { DraftRow } from "../../../../../../packages/ui/src/label-designer/types";
import type { PageConfig, TemplateBlock } from "../../../../../../packages/ui/src/label-designer/canvas/canvas-types";

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => Boolean(value) && typeof value === "object" && !Array.isArray(value);

function parse(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

export const readsAsDesign = (json: string) => isRecord(parse(json));

/** A design is either one layout, or a set of layouts by label type; without the asked type, the first one is shown. */
function layoutKey(design: Json, labelType: string): string | null {
  if (Array.isArray(design.blocks) || !isRecord(design.templates)) return null;
  const { templates } = design;
  return isRecord(templates[labelType]) ? labelType : (Object.keys(templates).find((key) => isRecord(templates[key])) ?? null);
}

export function readLayout(json: string, labelType: string): { blocks: TemplateBlock[]; page: Partial<PageConfig> } {
  const design = parse(json);
  if (!isRecord(design)) return { blocks: [], page: {} };
  const key = layoutKey(design, labelType);
  const layout = key === null ? design : ((design.templates as Json)[key] as Json);
  return {
    blocks: Array.isArray(layout.blocks) ? (layout.blocks as TemplateBlock[]) : [],
    page: isRecord(layout.page) ? (layout.page as Partial<PageConfig>) : {},
  };
}

/** Puts new blocks in the layout that is on screen and leaves every other part of the design as it was. */
export function writeBlocks(json: string, labelType: string, blocks: TemplateBlock[]): string {
  const design = parse(json);
  if (!isRecord(design)) return json;
  const key = layoutKey(design, labelType);
  const next =
    key === null
      ? { ...design, blocks }
      : { ...design, templates: { ...(design.templates as Json), [key]: { ...((design.templates as Json)[key] as Json), blocks } } };
  return JSON.stringify(next, null, 2);
}

export function readFields(json: string) {
  const parsed = parse(json);
  const items = Array.isArray(parsed) ? parsed : isRecord(parsed) && Array.isArray(parsed.fields) ? parsed.fields : [];
  const text = (...values: unknown[]) => values.find((value): value is string => typeof value === "string" && value !== "");
  return items.filter(isRecord).flatMap((item) => {
    const path = text(item.path, item.value_path, item.key);
    return path ? [{ path, label: text(item.label, item.label_en), label_ar: text(item.label_ar), type: text(item.type, item.data_type) }] : [];
  });
}

/** True when what is on screen is not what is stored. A blank name counts as no name. */
export function isUnsaved(draft: DraftRow | null, inUse: string, screen: { name: string; labelType: string; design: string }) {
  const stored = draft ? draft.draft_value : parse(inUse);
  const design = parse(screen.design);
  if (design === null || JSON.stringify(design) !== JSON.stringify(stored)) return true;
  return Boolean(draft) && ((draft?.draft_name ?? "") !== screen.name.trim() || draft?.label_type !== screen.labelType);
}

/** What the server says is wrong with a design, one plain line each. A layout can carry its own list of faults. */
export function readProblems(value: unknown, layout = ""): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (typeof entry === "string") return entry ? [layout ? `${layout}: ${entry}` : entry] : [];
    if (!isRecord(entry)) return [];
    const where = typeof entry.template_key === "string" ? entry.template_key : layout;
    if (Array.isArray(entry.errors) && entry.errors.length > 0) return readProblems(entry.errors, where);
    const place = [entry.path, entry.field].find((part) => typeof part === "string" && part);
    const what = [entry.message, entry.error, entry.code].find((part) => typeof part === "string" && part);
    return what ? [[where, place, what].filter(Boolean).join(": ")] : [];
  });
}
