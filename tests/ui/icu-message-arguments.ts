import type * as IcuParser from "@formatjs/icu-messageformat-parser";

// Jest 29's CommonJS runtime cannot load the ESM-only parser. Node can (as in __mocks__/next-intl.tsx).
const { parse, TYPE } = process.getBuiltinModule("module")
  .createRequire(__filename)("@formatjs/icu-messageformat-parser") as typeof IcuParser;

export { parse, TYPE };

/**
 * Sorted ICU argument names of a message, including arguments nested in plural, select and tag
 * branches. Branch text such as `one {yesterday}` is not an argument. A parse error throws.
 */
export function messagePlaceholders(message: string): string[] {
  const names: string[] = [];
  const walk = (elements: IcuParser.MessageFormatElement[]): void => {
    for (const element of elements) {
      if (element.type === TYPE.literal || element.type === TYPE.pound) continue;
      if (element.type === TYPE.tag) {
        walk(element.children);
        continue;
      }
      names.push(element.value);
      if (element.type === TYPE.plural || element.type === TYPE.select) {
        for (const option of Object.values(element.options)) walk(option.value);
      }
    }
  };
  walk(parse(message));
  return names.sort();
}
