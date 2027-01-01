import * as fs from "node:fs";
import * as path from "node:path";
import { resolveUiMessages, unwrapMessagesImport } from "@masarx/config";
import { loadMessages as loadConsoleMessages } from "../../../apps/console/i18n";
import { loadMessages as loadPortalMessages } from "../../../apps/portal/i18n";

type CatalogTree = Record<string, unknown>;

function readStringAt(catalog: CatalogTree, dotPath: string): unknown {
  return dotPath.split(".").reduce<unknown>((current, segment) => {
    if (!current || typeof current !== "object" || Array.isArray(current)) {
      return undefined;
    }
    return (current as CatalogTree)[segment];
  }, catalog);
}

function collectSourceFiles(rootDir: string, out: string[] = []): string[] {
  if (!fs.existsSync(rootDir)) return out;
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".next") {
      continue;
    }
    const fullPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__") continue;
      collectSourceFiles(fullPath, out);
      continue;
    }
    if (!/\.(?:[cm]?js|jsx|ts|tsx)$/.test(entry.name)) continue;
    if (/\.(?:test|spec)\.(?:[cm]?js|jsx|ts|tsx)$/.test(entry.name)) continue;
    out.push(fullPath);
  }
  return out;
}

describe("shared UI message catalog loader (#1607)", () => {
  const repoRoot = path.resolve(__dirname, "../../..");

  test("loads populated English and Arabic UI catalogs under unit Jest", () => {
    const enCatalog = resolveUiMessages("en");
    const arCatalog = resolveUiMessages("ar");

    expect(Object.keys(enCatalog).length).toBeGreaterThan(0);
    expect(Object.keys(arCatalog).length).toBeGreaterThan(0);

    const enTrace = readStringAt(enCatalog, "ui.investigation.trace");
    const arTrace = readStringAt(arCatalog, "ui.investigation.trace");
    const enCancel = readStringAt(enCatalog, "ui.automationMarketplace.cancel");
    const arCancel = readStringAt(arCatalog, "ui.automationMarketplace.cancel");

    expect(enTrace).toBe("Activity: {id}");
    expect(arTrace).toBe("النشاط: {id}");
    expect(enCancel).toBe("Cancel");
    expect(arCancel).toBe("إلغاء");
    expect(arTrace).not.toBe(enTrace);
    expect(arCancel).not.toBe(enCancel);
  });

  test("normalizes regional locales and falls back to populated English catalog", () => {
    expect(readStringAt(resolveUiMessages("ar-SA"), "ui.automationMarketplace.cancel")).toBe("إلغاء");
    expect(readStringAt(resolveUiMessages("en-US"), "ui.automationMarketplace.cancel")).toBe("Cancel");
    expect(readStringAt(resolveUiMessages("fr"), "ui.automationMarketplace.cancel")).toBe("Cancel");
    expect(readStringAt(resolveUiMessages(""), "ui.automationMarketplace.cancel")).toBe("Cancel");
  });

  test("unwraps direct, default-wrapped, and nested-default catalog imports", () => {
    const direct = { ui: { common: { ok: "OK" } } };
    expect(unwrapMessagesImport(direct)).toEqual(direct);
    expect(unwrapMessagesImport({ default: direct })).toEqual(direct);
    expect(unwrapMessagesImport({ default: { default: direct } } as never)).toEqual(direct);
    expect(unwrapMessagesImport(undefined)).toEqual({});
    expect(unwrapMessagesImport([] as never)).toEqual({});
  });

  test("console and portal message loaders merge shared UI and app catalogs under unit Jest", async () => {
    const consoleEn = (await loadConsoleMessages("en")) as CatalogTree;
    const consoleAr = (await loadConsoleMessages("ar")) as CatalogTree;
    const portalEn = (await loadPortalMessages("en")) as CatalogTree;
    const portalAr = (await loadPortalMessages("ar")) as CatalogTree;

    expect(readStringAt(consoleEn, "ui.automationMarketplace.cancel")).toBe("Cancel");
    expect(readStringAt(consoleAr, "ui.automationMarketplace.cancel")).toBe("إلغاء");
    expect(readStringAt(consoleEn, "app.title")).toBe("MasarX Console");
    expect(readStringAt(consoleAr, "observability.domainEvent.relatedTitle")).toBe("روابط ذات صلة");

    expect(readStringAt(portalEn, "ui.automationMarketplace.cancel")).toBe("Cancel");
    expect(readStringAt(portalAr, "ui.automationMarketplace.cancel")).toBe("إلغاء");
    expect(readStringAt(portalEn, "app.title")).toBe("MasarX Portal");
    expect(readStringAt(portalAr, "help.title")).toBe("المساعدة");
  });

  test.each([
    ["en", "Developer Hub", "API keys", "Shipment creation requests · last 7 days", "Sandbox"],
    ["ar", "مركز المطوّرين", "مفاتيح API", "طلبات إنشاء الشحنات خلال آخر ٧ أيام", "اختبار"],
  ])("merges shared and Portal Developer Hub messages in %s", async (locale, title, keys, logs, sandbox) => {
    const catalog = await loadPortalMessages(locale);
    expect(readStringAt(catalog, "portal.developer")).toMatchObject({
      title,
      cards: { keys, logs },
      reference: { sandbox },
    });
  });

  test("keeps packages/config/src/messages.ts as the single runtime loader for shared UI catalogs", () => {
    const directCatalogImport = /(?:packages\/config|@masarx\/config)\/messages\/(?:en|ar)\.json/;
    const relativeConfigCatalogImport = /\.\.\/messages\/(?:en|ar)\.json/;
    const runtimeRoots = [
      path.join(repoRoot, "packages"),
      path.join(repoRoot, "apps"),
      path.join(repoRoot, ".storybook"),
    ];
    // apps/console-v2/vite.config.ts extracts a build-time subset injected into __UI_MESSAGE_CATALOGS__.
    const allowedRuntimeReaders = new Set([
      "packages/config/src/messages.ts",
      "apps/console-v2/vite.config.ts",
    ]);

    const offenders: string[] = [];
    for (const root of runtimeRoots) {
      for (const filePath of collectSourceFiles(root)) {
        const relPath = path.relative(repoRoot, filePath).split(path.sep).join("/");
        if (allowedRuntimeReaders.has(relPath)) continue;
        const source = fs.readFileSync(filePath, "utf8");
        const isConfigPackageFile = relPath.startsWith("packages/config/");
        if (
          directCatalogImport.test(source) ||
          (isConfigPackageFile && relativeConfigCatalogImport.test(source))
        ) {
          offenders.push(relPath);
        }
      }
    }

    expect(offenders).toEqual([]);
  });
});
