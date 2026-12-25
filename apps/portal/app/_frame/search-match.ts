import type { UiCommandDefinition, UiReadRegistry } from "@masarx/api";
import { hasCapability } from "../../../../packages/ui/src/capabilities";
import { resolveCommandHrefForRouter, resolveCommandReadState } from "../../../../packages/ui/src/command-utils";

/** Lower case, without Arabic vowel marks, with the letter forms people mix when typing made equal. */
export function plainText(value: string) {
  return value
    .toLocaleLowerCase()
    .replace(/[\u064b-\u065f\u0670\u0640]/g, "")
    .replace(/[أإآ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .trim();
}

/** Every word typed must be in the name or its group; names that start with what was typed come first. */
export function bestMatches<T extends { label: string; note?: string }>(items: T[], query: string): T[] {
  const q = plainText(query);
  const words = q.split(/\s+/).filter(Boolean);
  if (!words.length) return items;
  const rank = (item: T) => {
    const label = plainText(item.label);
    const all = `${label} ${plainText(item.note ?? "")}`;
    if (!words.every((word) => all.includes(word))) return null;
    if (label.startsWith(q)) return 0;
    if (label.includes(` ${q}`)) return 1;
    return label.includes(q) ? 2 : 3;
  };
  return items
    .flatMap((item, index) => {
      const score = rank(item);
      return score === null ? [] : [{ item, score, index }];
    })
    .sort((a, b) => a.score - b.score || a.index - b.index)
    .map(({ item }) => item);
}

export type RunnableAction = { key: string; label: string; href: string };

/** Only actions this person can start from here: allowed, readable, with a page of their own and no ticked rows needed. */
export function runnableActions(
  commands: UiCommandDefinition[],
  {
    capabilities,
    registry,
    basePath,
    locale,
    taken,
  }: { capabilities: Set<string>; registry: UiReadRegistry | null | undefined; basePath: string; locale: string; taken: Set<string> }
): RunnableAction[] {
  const seen = new Set(taken);
  return commands.flatMap((command) => {
    const mode = command.selection?.mode;
    const href = resolveCommandHrefForRouter(command, basePath, "portal");
    // An action with no name in the person's language is left to the All actions page.
    const label = (locale.startsWith("ar") ? command.label_ar : command.label)?.trim();
    if (!href || !label || (mode && mode !== "none") || seen.has(href)) return [];
    if (!hasCapability(capabilities, command.capability) || resolveCommandReadState(command, registry, capabilities) !== "allowed") return [];
    seen.add(href);
    return [{ key: command.key, label, href }];
  });
}
