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

function createSaveViewHarness({
  locale = "en",
  occupiedSortChoices = new Set(),
  choiceCount = 3,
} = {}) {
  const words = (locale === "ar" ? kitAr : kitEn).list;
  let menuOpen = false;
  let selectedChoice = 0;
  let saveFormOpen = false;
  const pickedChoices = [];

  const isSaveVisible = () =>
    selectedChoice > 0 && !occupiedSortChoices.has(selectedChoice);

  const makeChoice = (index) => ({
    get visible() {
      return menuOpen && index < choiceCount;
    },
    get attr() {
      return selectedChoice === index ? "true" : "false";
    },
    click: async () => {
      pickedChoices.push(index);
      selectedChoice = index;
    },
  });

  const choicesLocator = {
    count: async () => choiceCount,
    first: () => makeChoice(0),
    nth: (index) => makeChoice(index),
    or: () => choicesLocator,
  };

  const menu = {
    get visible() {
      return menuOpen;
    },
    get count() {
      return menuOpen ? 1 : 0;
    },
    getByRole: () => choicesLocator,
  };

  const nameTextbox = {
    get focused() {
      return saveFormOpen;
    },
  };

  const saveButton = {
    get visible() {
      return isSaveVisible();
    },
    isVisible: async () => isSaveVisible(),
    click: async () => {
      if (!isSaveVisible()) {
        throw new Error("Save view button is not visible.");
      }
      saveFormOpen = true;
    },
  };

  const list = {
    getByRole: (role, { name }) => {
      if (
        role === "button" &&
        name instanceof RegExp &&
        name.test(words.sort)
      ) {
        return {
          click: async () => {
            menuOpen = true;
          },
        };
      }
      if (role === "button" && name === words.saveView) {
        return saveButton;
      }
      if (role === "textbox" && name === words.viewName) {
        return nameTextbox;
      }
      throw new Error(`Unexpected list locator: ${role} ${String(name)}`);
    },
  };

  const page = {
    keyboard: {
      press: async (key) => {
        if (key === "Escape") menuOpen = false;
      },
    },
    locator: (selector) => {
      if (selector === "html") {
        return {
          getAttribute: async (attr) => (attr === "lang" ? locale : null),
        };
      }
      if (selector.includes("[data-state]")) {
        return { count: async () => 0 };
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
    toHaveAttribute: async (attr, expected) => {
      expect(attr).toBe("aria-checked");
      expect(locator.attr).toBe(expected);
    },
    toBeFocused: async () => expect(locator.focused).toBe(true),
    not: {
      toHaveAttribute: async () => {},
    },
  });

  const { openPortalSaveView } = loadPortalListModule(assertLocator);
  return { page, pickedChoices, openPortalSaveView };
}

describe("openPortalSaveView", () => {
  test("advances to the next sort choice when the first sort already matches a saved view", async () => {
    const h = createSaveViewHarness({
      occupiedSortChoices: new Set([1]),
      choiceCount: 4,
    });
    const input = await h.openPortalSaveView(h.page, "portal-resource-table");
    expect(input.focused).toBe(true);
    expect(h.pickedChoices).toEqual([1, 2]);
  });

  test("fails explicitly via visibility assertion when every sort choice is already saved", async () => {
    const h = createSaveViewHarness({
      occupiedSortChoices: new Set([1, 2]),
      choiceCount: 3,
    });
    await expect(
      h.openPortalSaveView(h.page, "portal-resource-table"),
    ).rejects.toThrow();
    expect(h.pickedChoices).toEqual([1, 2]);
  });
});

describe("Portal E2E specs clean up persisted saved views", () => {
  test.each([
    "../../e2e/logging-table-events.spec.ts",
    "../../e2e/portal-wildcard-surfaces.spec.ts",
  ])(
    "%s removes saved views it creates so shared accounts stay isolated",
    (relPath) => {
      const specSource = fs.readFileSync(
        path.resolve(__dirname, relPath),
        "utf8",
      );
      expect(specSource).toContain("removePortalSavedView");
    },
  );
});
