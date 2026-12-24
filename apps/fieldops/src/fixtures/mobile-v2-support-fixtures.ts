// PREVIEW/DEV FIXTURE — DO NOT IMPORT IN PRODUCTION.
// See ./README.md for the production cutover procedure.
//
// Live topics come from mobile_support_policy.

import type { MobileV2SupportTopic } from "../mobile-v2-driver-comms";

export const MOBILE_V2_PREVIEW_SUPPORT_TOPICS: ReadonlyArray<MobileV2SupportTopic> = Object.freeze([
  Object.freeze({ id: "customer", labelEn: "Customer or address", labelAr: "العميل أو العنوان", icon: "user" as const }),
  Object.freeze({ id: "vehicle", labelEn: "Vehicle problem", labelAr: "مشكلة في المركبة", icon: "truck" as const }),
  Object.freeze({ id: "running_late", labelEn: "Running late", labelAr: "التأخر عن الموعد", icon: "clock" as const }),
  Object.freeze({ id: "other", labelEn: "Something else", labelAr: "أمر آخر", icon: "message" as const }),
]);
