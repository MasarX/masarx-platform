import {
  groupPermissions,
  levelOf,
  policyChanges,
  readRoles,
  setLevel,
  togglePermission,
} from "../../apps/portal/app/access/_parts/access-model";
import {
  momentInZone,
  readStart,
} from "../../apps/portal/app/settings/_parts/request";
import {
  HIDDEN,
  hasHidden,
  settingChanges,
  settingFields,
  withValue,
} from "../../apps/portal/app/settings/_parts/settings-model";
import { readSetup } from "../../apps/portal/app/settings/_parts/setup-model";
import {
  isUnsaved,
  readLayout,
  readProblems,
  writeBlocks,
} from "../../apps/portal/app/labels/designer/_parts/designer-model";

describe("access", () => {
  const policy = {
    capabilities: [
      "shipments.read",
      "shipments.create",
      "labels.download",
      "new_thing.read",
    ].map((key) => ({ key })),
    roles: [
      { key: "clerk", label: "Clerk", capability_keys: ["shipments.read"] },
      { key: "boss", label: "Boss", capability_keys: ["*"] },
    ],
  };
  const shipments = groupPermissions(
    policy.capabilities.map((entry) => entry.key),
  ).find((area) => area.key === "shipments")!;
  const level = (value: unknown, key = "clerk") =>
    levelOf(shipments, (permission) =>
      readRoles(value)
        .find((role) => role.key === key)!
        .permissions.has(permission),
    );

  it("keeps a permission it does not know visible under other", () => {
    expect(groupPermissions(["new_thing.read"])).toEqual([
      { key: "other", permissions: ["new_thing.read"] },
    ]);
  });

  it("gives view, everything and nothing without touching other roles", () => {
    const full = setLevel(policy, "clerk", shipments, "full");
    expect(level(policy)).toBe("view");
    expect(level(full)).toBe("full");
    expect(level(togglePermission(full, "clerk", "shipments.create"))).toBe(
      "view",
    );
    expect(level(setLevel(full, "clerk", shipments, "none"))).toBe("none");
    expect(
      readRoles(full).find((role) => role.key === "boss")!.permissions,
    ).toEqual(new Set(["*"]));
  });

  it("does not take single permissions from a role that has everything", () => {
    expect(
      readRoles(setLevel(policy, "boss", shipments, "none")).find(
        (role) => role.key === "boss",
      )!.everything,
    ).toBe(true);
  });

  it("lists what a change gives and takes, and nothing after it is undone", () => {
    const next = togglePermission(policy, "clerk", "shipments.create");
    expect(policyChanges(policy, next)!.role.updated).toEqual([
      expect.objectContaining({
        key: "clerk",
        added: ["shipments.create"],
        removed: [],
      }),
    ]);
    expect(
      policyChanges(
        policy,
        togglePermission(next, "clerk", "shipments.create"),
      )!.count,
    ).toBe(0);
  });
});

describe("settings change", () => {
  const value = {
    version: 3,
    enabled: false,
    retry: { times: 2, codes: ["a"] },
    key: HIDDEN,
    steps: [{ id: 1 }],
  };

  it("shows each value with a fitting control and leaves the version out", () => {
    expect(
      settingFields(value).map((field) => [field.path.join("."), field.kind]),
    ).toEqual([
      ["enabled", "switch"],
      ["retry.times", "number"],
      ["retry.codes", "list"],
      ["key", "hidden"],
      ["steps", "code"],
    ]);
  });

  it("changes one value and reports only that one", () => {
    const next = withValue(value, ["retry", "times"], 5);
    expect(settingChanges(value, next)).toEqual([
      { path: ["retry", "times"], from: 2, to: 5 },
    ]);
    expect(value.retry.times).toBe(2);
  });

  it("finds a hidden value at any depth", () => {
    expect(hasHidden(value)).toBe(true);
    expect(hasHidden(withValue(value, ["key"], "typed again"))).toBe(false);
    expect(hasHidden({ list: [{ secret: HIDDEN }] })).toBe(true);
  });

  it("reads the start time on the clock of the organization", () => {
    expect(momentInZone("2026-12-26T09:00", "Asia/Riyadh")).toBe(
      "2026-12-26T06:00:00.000Z",
    );
    // The day New York moves its clock forward.
    expect(momentInZone("2026-03-08T12:00", "America/New_York")).toBe(
      "2026-03-08T16:00:00.000Z",
    );
    expect(momentInZone("soon", "Asia/Riyadh")).toBeNull();
  });

  it("treats no start as now and refuses a broken one", () => {
    expect(readStart("")).toEqual({ ok: true, at: null });
    expect(readStart("nonsense")).toEqual({ ok: false });
  });
});

describe("setup", () => {
  const readiness = (more: object) =>
    ({
      healthy: false,
      settings_defaults: { present_count: 100, required_count: 100 },
      workflow_bindings: { present_count: 7, required_count: 7 },
      integration_plugins: { healthy_count: 1, required_count: 1 },
      label_design: {
        present_count: 3,
        required_count: 3,
        renderer_provider_status: "missing",
      },
      ...more,
    }) as unknown as Parameters<typeof readSetup>[0];

  it("never reads as finished while something is open", () => {
    const setup = readSetup(
      readiness({
        settings_defaults: { present_count: 1000, required_count: 1000 },
      }),
    );
    expect(setup).toMatchObject({ ready: false, open: 1, percent: 99 });
    expect(setup.items.find((item) => item.key === "labels")!.notes).toEqual([
      { key: "rendererMissing", count: 1 },
    ]);
  });

  it("follows the server when it says all is ready", () => {
    expect(readSetup(readiness({ healthy: true }))).toMatchObject({
      ready: true,
      percent: 100,
    });
  });
});

describe("label designer", () => {
  const design = JSON.stringify({
    templates: {
      shipping: { page: { dpi: 203 }, blocks: [] },
      return: { blocks: [{ type: "text" }] },
    },
    note: "keep",
  });

  it("changes only the layout on screen", () => {
    const next = writeBlocks(design, "shipping", [{ type: "line" }] as never);
    expect(readLayout(next, "shipping").blocks).toHaveLength(1);
    expect(JSON.parse(next)).toMatchObject({
      note: "keep",
      templates: {
        shipping: { page: { dpi: 203 } },
        return: { blocks: [{ type: "text" }] },
      },
    });
  });

  it("knows when the screen differs from what is stored", () => {
    expect(
      isUnsaved(null, design, {
        name: "",
        labelType: "shipping",
        design: JSON.stringify(JSON.parse(design), null, 2),
      }),
    ).toBe(false);
    expect(
      isUnsaved(null, design, {
        name: "",
        labelType: "shipping",
        design: writeBlocks(design, "return", []),
      }),
    ).toBe(true);
  });

  it("reads faults inside a layout, names what they are about and lists each once", () => {
    const fault = {
      code: "blocks_overlap",
      message: "collidable blocks overlap",
      block: { type: "text", fallback: "Text" },
      other_block: { type: "image" },
    };
    expect(
      readProblems([
        {
          code: "template_renderer_config_invalid",
          template_key: "shipping",
          errors: [fault, { ...fault }],
        },
      ]),
    ).toEqual([
      {
        code: "blocks_overlap",
        message: "collidable blocks overlap",
        items: ["Text", "image"],
      },
    ]);
    expect(readProblems([{ code: "page_missing" }])).toEqual([
      { code: "page_missing", message: "page missing", items: [] },
    ]);
    expect(readProblems(undefined)).toEqual([]);
  });
});
