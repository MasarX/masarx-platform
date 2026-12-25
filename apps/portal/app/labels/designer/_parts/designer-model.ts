import type { DraftRow } from "../../../../../../packages/ui/src/label-designer/types";
import type {
  PageConfig,
  TemplateBlock,
} from "../../../../../../packages/ui/src/label-designer/canvas/canvas-types";

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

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
  return isRecord(templates[labelType])
    ? labelType
    : (Object.keys(templates).find((key) => isRecord(templates[key])) ?? null);
}

export function readLayout(
  json: string,
  labelType: string,
): { blocks: TemplateBlock[]; page: Partial<PageConfig> } {
  const design = parse(json);
  if (!isRecord(design)) return { blocks: [], page: {} };
  const key = layoutKey(design, labelType);
  const layout =
    key === null ? design : ((design.templates as Json)[key] as Json);
  return {
    blocks: Array.isArray(layout.blocks)
      ? (layout.blocks as TemplateBlock[])
      : [],
    page: isRecord(layout.page) ? (layout.page as Partial<PageConfig>) : {},
  };
}

/** Puts new blocks in the layout that is on screen and leaves every other part of the design as it was. */
export function writeBlocks(
  json: string,
  labelType: string,
  blocks: TemplateBlock[],
): string {
  const design = parse(json);
  if (!isRecord(design)) return json;
  const key = layoutKey(design, labelType);
  const next =
    key === null
      ? { ...design, blocks }
      : {
          ...design,
          templates: {
            ...(design.templates as Json),
            [key]: { ...((design.templates as Json)[key] as Json), blocks },
          },
        };
  return JSON.stringify(next, null, 2);
}

export function readFields(json: string) {
  const parsed = parse(json);
  const items = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.fields)
      ? parsed.fields
      : [];
  const text = (...values: unknown[]) =>
    values.find(
      (value): value is string => typeof value === "string" && value !== "",
    );
  return items.filter(isRecord).flatMap((item) => {
    const path = text(item.path, item.value_path, item.key);
    return path
      ? [
          {
            path,
            label: text(item.label, item.label_en),
            label_ar: text(item.label_ar),
            type: text(item.type, item.data_type),
            group: text(item.group) ?? "",
            example:
              typeof item.example === "string" || typeof item.example === "number"
                ? String(item.example)
                : "",
          },
        ]
      : [];
  });
}

/** True when what is on screen is not what is stored. A blank name counts as no name. */
export function isUnsaved(
  draft: DraftRow | null,
  inUse: string,
  screen: { name: string; labelType: string; design: string },
) {
  const stored = draft ? draft.draft_value : parse(inUse);
  const design = parse(screen.design);
  if (design === null || JSON.stringify(design) !== JSON.stringify(stored))
    return true;
  return (
    Boolean(draft) &&
    ((draft?.draft_name ?? "") !== screen.name.trim() ||
      draft?.label_type !== screen.labelType)
  );
}

export type Problem = { code: string; message: string; items: string[] };

/** The name a person sees for something on the label. */
function itemName(block: unknown): string | null {
  if (!isRecord(block)) return null;
  const name = [block.name, block.fallback, block.value_path, block.type].find(
    (part) => typeof part === "string" && part.trim(),
  );
  return typeof name === "string" ? name : null;
}

/** What the server says is wrong with a design. A layout can carry its own list of faults, and the same fault is listed once. */
export function readProblems(value: unknown): Problem[] {
  const found = new Map<string, Problem>();
  const read = (entries: unknown) => {
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      const fault: Json | null =
        typeof entry === "string" && entry
          ? { message: entry }
          : isRecord(entry)
            ? entry
            : null;
      if (!fault) continue;
      if (Array.isArray(fault.errors) && fault.errors.length > 0) {
        read(fault.errors);
        continue;
      }
      const code = typeof fault.code === "string" ? fault.code : "";
      const message = [
        fault.message,
        fault.error,
        code.replace(/_/g, " "),
      ].find((part): part is string => typeof part === "string" && part !== "");
      if (!message) continue;
      const items = [itemName(fault.block), itemName(fault.other_block)].filter(
        (name): name is string => name !== null,
      );
      found.set(JSON.stringify([code, message, items]), {
        code,
        message,
        items,
      });
    }
  };
  read(value);
  return [...found.values()];
}
