// #600: the values the preview screen gives the Today tab, kept out of the
// screen so tests pin the wiring: the route read's Today projection, and
// pre-shift blockers that are the fixture's only in the showcase.

import { MOBILE_V2_PREVIEW_TODAY } from "./fixtures";
import type { MobileV2RouteEnvelope } from "./mobile-v2-rpc-hooks";
import type { MobileV2TodayPreShiftBlocker, MobileV2TodaySummary } from "./mobile-v2-today-screen";

export function selectMobileV2TodayTabProps(
  route: Pick<MobileV2RouteEnvelope, "today">,
  isShowcase: boolean,
  liveBlockers: ReadonlyArray<MobileV2TodayPreShiftBlocker>,
): MobileV2TodaySummary & { readonly blockers: ReadonlyArray<MobileV2TodayPreShiftBlocker> } {
  return { ...route.today, blockers: isShowcase ? MOBILE_V2_PREVIEW_TODAY.blockers : liveBlockers };
}
