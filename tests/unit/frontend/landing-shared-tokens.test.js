const fs = require("fs");
const path = require("path");
const {
  readSharedUiTokenCss,
  sharedUiTokenCss,
} = require("../../../scripts/frontend/landing-shared-tokens");

// #162 slice 3: landing colour names alias the shared tokens in both themes,
// so the landing and tracking pages follow the one palette (#1692).
const repoRoot = path.resolve(__dirname, "..", "..", "..");
const appCss = fs.readFileSync(path.join(repoRoot, "docs/marketing/landing-v2/app.css"), "utf8");
// The token rules sit at the top of app.css, before the first element rule.
const tokenCss = readSharedUiTokenCss(repoRoot) + appCss.slice(0, appCss.indexOf("\n* {"));

const ALIASES = {
  light: { "--bg": "#EEF4F0", "--text": "#0A1F16", "--brand": "#FFD91A", "--surface-strong": "#FFFFFF" },
  dark: { "--bg": "#07160F", "--text": "#EAFAF1", "--brand": "#FFD91A", "--surface-strong": "#0E2219" },
};

function themeProps(theme) {
  const selectors = new Set([":root", "html", 'html[data-variant="ai"]', `html[data-theme="${theme}"]`]);
  if (theme === "dark") selectors.add(':root[data-theme="dark"]');
  const props = {};
  for (const [, selector, body] of tokenCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!selectors.has(selector.replace(/\/\*[\s\S]*?\*\//g, "").trim())) continue;
    for (const declaration of body.split(";")) {
      const colon = declaration.indexOf(":");
      const name = declaration.slice(0, colon).trim();
      if (colon > 0 && name.startsWith("--")) props[name] = declaration.slice(colon + 1).trim();
    }
  }
  return props;
}

function resolveHex(props, name) {
  const value = props[name].replace(/var\((--[\w-]+)\)/g, (_, ref) => props[ref]);
  const rgb = /^rgb\((\d+) (\d+) (\d+)\)$/.exec(value);
  if (!rgb) return value.toUpperCase();
  return `#${rgb.slice(1).map((n) => Number(n).toString(16).padStart(2, "0")).join("")}`.toUpperCase();
}

describe("landing shared tokens", () => {
  test("the build copies only the shared --ui-* tokens for both themes", () => {
    const css = readSharedUiTokenCss(repoRoot);
    expect(css).toMatch(/^:root \{\n {2}--ui-paper: 238 244 240;/);
    expect(css).toContain(':root[data-theme="dark"] {\n  --ui-paper: 7 22 15;');
    expect(css).not.toMatch(/color-scheme|--font-|--app-font-/);
    expect(() => sharedUiTokenCss(".x { --ui-paper: 1 2 3; }")).toThrow(/no ":root" block/);
  });

  for (const theme of ["light", "dark"]) {
    test(`${theme} aliases resolve to the shared token values`, () => {
      const props = themeProps(theme);
      for (const [name, shipped] of Object.entries(ALIASES[theme])) {
        expect([name, props[name]]).toEqual([name, expect.stringMatching(/^rgb\(var\(--ui-[a-z-]+\)\)$/)]);
        expect([name, resolveHex(props, name)]).toEqual([name, shipped]);
      }
    });
  }
});
