import * as fs from "node:fs";
import * as path from "node:path";
import { messagePlaceholders } from "../ui/icu-message-arguments";

const AREAS = path.resolve(__dirname, "../../apps/portal/messages/areas");
const files = (locale: string) =>
  fs
    .readdirSync(path.join(AREAS, locale))
    .filter((name) => name.endsWith(".json"))
    .sort();

function texts(value: unknown, prefix = ""): [string, unknown][] {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return [[prefix, value]];
  return Object.entries(value).flatMap(([key, entry]) =>
    texts(entry, prefix ? `${prefix}.${key}` : key),
  );
}
const read = (locale: string, file: string) =>
  new Map(
    texts(
      JSON.parse(fs.readFileSync(path.join(AREAS, locale, file), "utf8")),
    ).filter(([key]) => key),
  );

const placeholders = (text: unknown) =>
  [...new Set(messagePlaceholders(String(text)))].join(" ");

describe("Portal area messages", () => {
  it("has the same files in English and Arabic", () => {
    expect(files("en").length).toBeGreaterThan(0);
    expect(files("ar")).toEqual(files("en"));
  });

  it.each(files("en"))(
    "%s says the same things in English and Arabic",
    (file) => {
      const en = read("en", file);
      const ar = read("ar", file);
      expect([...ar.keys()].sort()).toEqual([...en.keys()].sort());

      const empty = (["en", "ar"] as const).flatMap((locale) =>
        [...(locale === "en" ? en : ar)]
          .filter(([, text]) => typeof text !== "string" || !text.trim())
          .map(([key]) => `${locale} ${key}`),
      );
      expect(empty).toEqual([]);

      const different = [...en].flatMap(([key, text]) => {
        const [first, second] = [text, ar.get(key)].map((entry) =>
          placeholders(entry),
        );
        return first === second
          ? []
          : [`${key}: English "${first}", Arabic "${second}"`];
      });
      expect(different).toEqual([]);
    },
  );
});
