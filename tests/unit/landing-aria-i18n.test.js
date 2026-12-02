const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");
const { spawnSync } = require("child_process");

const repoRoot = path.resolve(__dirname, "..", "..");
const landingDir = path.join(repoRoot, "docs", "marketing", "landing-v2");
const PRODUCT_NAME = "MasarX";

function loadI18n() {
  const sandbox = { window: {} };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(landingDir, "content.js"), "utf8"), sandbox);
  return sandbox.window.MASARX_LANDING.i18n;
}

function openingTagsWithAriaLabel(html) {
  return [...html.matchAll(/<[a-zA-Z][^>]*\saria-label="([^"]*)"[^>]*>/g)].map((m) => ({ tag: m[0], label: m[1] }));
}

function buildLanding() {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "landing-aria-"));
  const res = spawnSync(
    process.execPath,
    [path.join(repoRoot, "scripts", "frontend", "build-landing.js"), "--out", outDir],
    {
      cwd: repoRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        NEXT_PUBLIC_SUPABASE_URL: "",
        LANDING_SITE_URL: "https://example.com",
        LANDING_DOCS_URL: "https://example.com/docs",
        LANDING_APP_URL: "https://example.com/app",
        LANDING_CONTACT_ENDPOINT: "https://example.com/marketing-lead-intake",
        LANDING_TENANT_SIGNUP_ENDPOINT: "https://example.com/tenant-signup-intake",
        LANDING_CLIENTS_ENDPOINT: "https://example.com/marketing-lead-intake/clients",
        LANDING_DRIVER_APPLICATION_DOCUMENTS_ENDPOINT: "https://documents.example.test/return",
        LANDING_TURNSTILE_SITE_KEY: "0x4AAAAAAA",
      },
    }
  );
  if (res.status !== 0) throw new Error(`build-landing.js failed (code=${res.status})\n${res.stderr || ""}`);
  return outDir;
}

describe("landing accessible names come from the catalog", () => {
  const i18n = loadI18n();

  test.each(["index.html", "track.html"])("%s: every aria-label except the product name has an EN and AR catalog key", (file) => {
    const tags = openingTagsWithAriaLabel(fs.readFileSync(path.join(landingDir, file), "utf8"))
      .filter(({ label }) => label !== PRODUCT_NAME);
    expect(tags.length).toBeGreaterThan(0);
    for (const { tag, label } of tags) {
      const key = tag.match(/\sdata-i18n-aria="([^"]+)"/)?.[1];
      expect({ label, key }).toEqual({ label, key: expect.any(String) });
      expect(i18n[key]).toEqual({ en: label, ar: expect.stringMatching(/\S/) });
      expect(i18n[key].ar).not.toMatch(/[A-Za-z]/);
    }
  });

  test("built Arabic landing and tracking pages have no English accessible names apart from the product name", () => {
    const outDir = buildLanding();
    const cases = [
      [path.join("ar", "index.html"), ["القائمة", "التنقل الرئيسي", "أبرز المزايا", "معاينة دورة حياة الطلب", "كيف تعمل"]],
      [path.join("ar", "track", "index.html"), ["القائمة", "التنقل الرئيسي", "أبرز مزايا التتبع", "خريطة موقع الشحنة"]],
    ];
    for (const [file, expected] of cases) {
      const labels = openingTagsWithAriaLabel(fs.readFileSync(path.join(outDir, file), "utf8")).map((t) => t.label);
      expect(labels).toEqual(expect.arrayContaining(expected));
      expect(labels.filter((label) => label !== PRODUCT_NAME && /[A-Za-z]/.test(label))).toEqual([]);
    }
    const enLabels = openingTagsWithAriaLabel(fs.readFileSync(path.join(outDir, "index.html"), "utf8")).map((t) => t.label);
    expect(enLabels).toEqual(expect.arrayContaining(["Menu", "Primary", "Key highlights", "Order lifecycle preview", "How it works"]));
  });
});
