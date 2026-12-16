import {
  MAX_WORK_COUNT_TILES,
  resourceKeyFromNavigationHref,
  selectWorkCountTiles,
  type WorkCountCandidate,
} from "../../packages/ui/src/work-count-tiles";
import { selectRoutesNeedingAction } from "../../packages/ui/src/route-needs-action";

// The home summary tiles show the role's work counts (#2322). The Console and Portal dashboard and the
// Console V2 dashboard both pick them with selectWorkCountTiles.
const candidate = (
  key: string,
  count: number | null | undefined,
  overrides: Partial<WorkCountCandidate> = {},
) => ({
  key,
  label: `${key} list`,
  href: `/console/resources/${key}`,
  count,
  ...overrides,
});

describe("selectWorkCountTiles (#2322)", () => {
  it("keeps the role's readable counts in navigation order, up to four", () => {
    const tiles = selectWorkCountTiles([
      candidate("shipments", 12),
      candidate("manual_review_tasks", 3, { detail: "1 assigned to you" }),
      candidate("pickups", 0),
      candidate("exceptions", 7),
      candidate("cod_reconciliation", 5),
    ]);

    expect(MAX_WORK_COUNT_TILES).toBe(4);
    expect(tiles).toEqual([
      {
        key: "shipments",
        label: "shipments list",
        href: "/console/resources/shipments",
        count: 12,
        detail: null,
      },
      {
        key: "manual_review_tasks",
        label: "manual_review_tasks list",
        href: "/console/resources/manual_review_tasks",
        count: 3,
        detail: "1 assigned to you",
      },
      // A clear list still counts as work information.
      {
        key: "pickups",
        label: "pickups list",
        href: "/console/resources/pickups",
        count: 0,
        detail: null,
      },
      {
        key: "exceptions",
        label: "exceptions list",
        href: "/console/resources/exceptions",
        count: 7,
        detail: null,
      },
    ]);
  });

  it("leaves out counts that did not load and lists the role cannot open", () => {
    const tiles = selectWorkCountTiles([
      candidate("unloaded", null),
      candidate("missing", undefined),
      candidate("negative", -1),
      candidate("fraction", 2.5),
      candidate("no_link", 4, { href: null }),
      candidate("blank_link", 4, { href: "  " }),
      candidate("no_label", 4, { label: " " }),
      candidate("shipments", 9),
      candidate("SHIPMENTS", 9),
    ]);

    expect(tiles.map((tile) => tile.key)).toEqual(["shipments"]);
  });

  it("returns no tiles when the role has no readable count, so the page shows the view line", () => {
    expect(selectWorkCountTiles([candidate("shipments", null)])).toEqual([]);
    expect(selectWorkCountTiles([])).toEqual([]);
  });

  it("reads the resource a navigation link opens", () => {
    expect(
      resourceKeyFromNavigationHref("/console/resources/Shipments?view=open"),
    ).toBe("shipments");
    expect(resourceKeyFromNavigationHref("/operate/dispatch")).toBeNull();
    expect(resourceKeyFromNavigationHref(null)).toBeNull();
  });
});

describe("selectRoutesNeedingAction (#2322)", () => {
  const lane = (
    key: string,
    hasRisk: boolean,
    hasAssignment: boolean,
    href: string | null = `/console/operations/routes/${key}`,
  ) => ({
    key,
    label: key.replace(/_/g, " "),
    href,
    routeSignals: { hasRisk, hasAssignment },
  });

  it("puts late and exception lists first, then lists of routes to assign", () => {
    const picked = selectRoutesNeedingAction([
      lane("route_plans", false, false),
      lane("route_assignments", false, true),
      lane("route_exceptions", true, false),
      lane("late_routes", true, true),
    ]);

    expect(
      picked.map(({ lane: entry, reason }) => [entry.key, reason]),
    ).toEqual([
      ["late_routes", "risk"],
      ["route_exceptions", "risk"],
      ["route_assignments", "assignment"],
    ]);
  });

  it("leaves out lists the role cannot open and lists without route signals", () => {
    expect(
      selectRoutesNeedingAction([
        lane("route_exceptions", true, false, null),
        {
          key: "drivers",
          label: "drivers",
          href: "/console/operations/routes/drivers",
          routeSignals: null,
        },
      ]),
    ).toEqual([]);
  });
});
