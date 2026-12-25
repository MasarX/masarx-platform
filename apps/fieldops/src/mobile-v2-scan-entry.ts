// How the parcel scanner opens: where Back returns to, its title and the action chosen first.

import * as React from "react";

import type { FieldOpsStrings } from "./i18n";
import type { MobileV2LoaderPolicy } from "./mobile-v2-loader-policy";
import type { MobileV2Task } from "./mobile-v2-tasks-types";

const SCAN_TABS: ReadonlySet<string> = new Set(["mobile-scan", "mobile-loader-scan"]);

/** The last screen shown before the scanner, so Back goes there and not always to Tasks. */
export function useMobileV2ScanOriginTab(activeTabId: string): string {
  const origin = React.useRef("mobile-tasks");
  React.useEffect(() => {
    if (!SCAN_TABS.has(activeTabId)) origin.current = activeTabId;
  }, [activeTabId]);
  return origin.current;
}

/** Only a loader works the hub floor. Everyone else scans parcels onto a vehicle. */
export function resolveMobileV2ScanTitle(activeRole: string, strings: FieldOpsStrings): string {
  return activeRole === "loader" ? strings.shell.screenTitles.loaderScan : strings.shell.screenTitles.parcelScan;
}

/** The action the person picked, else the tenant's default for a loader and Load for others. */
export function resolveMobileV2ScanActionKey(
  picked: string | null,
  activeRole: string,
  policy: Pick<MobileV2LoaderPolicy, "defaultAction">,
): string {
  return picked ?? (activeRole === "loader" ? policy.defaultAction : "load");
}

/** The caller's own stop that carries this tracking number, or null when it is not on their route. */
export function resolveMobileV2LookupStopId(
  parcel: string,
  tasks: ReadonlyArray<Pick<MobileV2Task, "task_id" | "code">>,
): string | null {
  const code = parcel.trim().toLowerCase();
  if (code === "") return null;
  const task = tasks.find((row) => row.task_id.startsWith("stop:") && row.code?.trim().toLowerCase() === code);
  return task === undefined ? null : task.task_id.slice("stop:".length);
}
