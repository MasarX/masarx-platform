const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

const kitEn = require("../../../apps/portal/messages/areas/en/kit.json");
const kitAr = require("../../../apps/portal/messages/areas/ar/kit.json");

const source = fs.readFileSync(
  path.resolve(__dirname, "../../e2e/utils/portal-list.ts"),
  "utf8",
);
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true },
}).outputText;

function loadPortalListModule(expectImpl) {
  const mod = { exports: {} };
  const customRequire = (specifier) => {
    if (specifier === "@playwright/test") return { expect: expectImpl };
    if (specifier.endsWith("ar/kit.json")) return kitAr;
    if (specifier.endsWith("en/kit.json")) return kitEn;
    throw new Error(`Unexpected require: ${specifier}`);
  };
  new Function("exports", "require", "module", compiled)(
    mod.exports,
    customRequire,
    mod,
  );
  return mod.exports;
}

function createHarness({
  locale = "en",
  mode = "server",
  canShareVisible = false,
} = {}) {
  const clicks = [];
  const makeLocator = ({
    visible = false,
    count = visible ? 1 : 0,
    label = "",
  } = {}) => ({
    visible,
    count,
    label,
    isVisible: async () => visible,
    click: async () => {
      clicks.push(label);
    },
    or(other) {
      return makeLocator({
        visible: visible || other.visible,
        count: count + other.count,
        label: `${label}|${other.label}`,
      });
    },
  });

  const words = (locale === "ar" ? kitAr : kitEn).list;
  const menu = {
    visible: true,
    getByRole: (role, { name }) => {
      expect(role).toBe("menuitem");
      if (name === words.shareView) {
        return makeLocator({
          visible: canShareVisible,
          count: canShareVisible ? 1 : 0,
          label: `menuitem:${name}`,
        });
      }
      if (name === words.deleteView) {
        return makeLocator({
          visible: true,
          count: 1,
          label: `menuitem:${name}`,
        });
      }
      throw new Error(`Unexpected menuitem: ${name}`);
    },
  };

  const list = {
    getByRole: (role, { name }) => {
      expect(role).toBe("button");
      if (name.includes(words.viewOptions.split("{name}")[0])) {
        return makeLocator({
          visible: mode === "server",
          label: `options:${name}`,
        });
      }
      if (name.includes(words.removeView.split("{name}")[0])) {
        return makeLocator({
          visible: mode === "local",
          label: `remove:${name}`,
        });
      }
      throw new Error(`Unexpected button: ${name}`);
    },
  };

  const page = {
    locator: (selector) => {
      if (selector === "html") {
        return {
          getAttribute: async (attr) => (attr === "lang" ? locale : null),
        };
      }
      throw new Error(`Unexpected selector: ${selector}`);
    },
    getByTestId: () => list,
    getByRole: (role) => {
      if (role === "menu") return menu;
      throw new Error(`Unexpected page role: ${role}`);
    },
  };

  const assertLocator = (locator) => ({
    toBeVisible: async () => expect(locator.visible).toBe(true),
    toHaveCount: async (expected) => expect(locator.count).toBe(expected),
  });

  const { removePortalSavedView } = loadPortalListModule(assertLocator);
  return { page, clicks, removePortalSavedView };
}

describe("removePortalSavedView", () => {
  test.each([
    { locale: "en", canShare: false },
    { locale: "en", canShare: true },
    { locale: "ar", canShare: false },
    { locale: "ar", canShare: true },
  ])(
    "deletes server-backed saved views via SavedViewMenu and verifies share permission (%j)",
    async ({ locale, canShare }) => {
      const h = createHarness({
        locale,
        mode: "server",
        canShareVisible: canShare,
      });
      const mode = await h.removePortalSavedView(
        h.page,
        "portal-resource-table",
        "Mine 1",
        {
          canShare,
        },
      );
      expect(mode).toBe("server");
      const words = (locale === "ar" ? kitAr : kitEn).list;
      expect(h.clicks).toEqual([
        `options:${words.viewOptions.replace("{name}", "Mine 1")}`,
        `menuitem:${words.deleteView}`,
      ]);
    },
  );

  test("rejects when share permission visibility contradicts canShare expectation", async () => {
    const h = createHarness({
      locale: "en",
      mode: "server",
      canShareVisible: true,
    });
    await expect(
      h.removePortalSavedView(h.page, "portal-resource-table", "Mine 1", {
        canShare: false,
      }),
    ).rejects.toThrow();
  });

  test("falls back to inline remove button when server views are unavailable", async () => {
    const h = createHarness({ locale: "en", mode: "local" });
    const mode = await h.removePortalSavedView(
      h.page,
      "portal-resource-table",
      "Mine 1",
      {
        canShare: false,
      },
    );
    expect(mode).toBe("local");
    expect(h.clicks).toEqual(["remove:Remove view Mine 1"]);
  });
});
