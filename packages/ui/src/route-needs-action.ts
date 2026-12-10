// Route lists that need action lead the route operations workspace (#2322): late and exception lists
// first, then lists of routes to assign. The signals come from each list's own read definition.

export type RouteActionReason = "risk" | "assignment";

type RouteActionCandidate = {
  key: string;
  label: string;
  href: string | null;
  routeSignals?: { hasRisk: boolean; hasAssignment: boolean } | null;
};

export type RouteActionLane<T extends RouteActionCandidate> = {
  lane: T;
  reason: RouteActionReason;
};

/** The lists that can be opened and carry a late, exception or assignment signal, most urgent first. */
export function selectRoutesNeedingAction<T extends RouteActionCandidate>(
  lanes: T[],
): RouteActionLane<T>[] {
  return lanes
    .flatMap((lane): RouteActionLane<T>[] => {
      if (!lane.href || !lane.routeSignals) return [];
      if (lane.routeSignals.hasRisk) return [{ lane, reason: "risk" }];
      if (lane.routeSignals.hasAssignment)
        return [{ lane, reason: "assignment" }];
      return [];
    })
    .sort((left, right) => {
      if (left.reason !== right.reason) return left.reason === "risk" ? -1 : 1;
      return left.lane.label.localeCompare(right.lane.label);
    });
}
