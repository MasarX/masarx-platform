// PREVIEW/DEV FIXTURE — DO NOT IMPORT IN PRODUCTION.
// See ./README.md for the production cutover procedure.

import type { MobileV2Inbox } from "../mobile-v2-driver-comms";

export const MOBILE_V2_PREVIEW_INBOX: MobileV2Inbox = {
  unreadCount: 1,
  items: [
    {
      id: "n-1",
      topicLabelEn: "Customer or address",
      topicLabelAr: "العميل أو العنوان",
      body: "The hospital stop is a priority. Please do it after lunch.",
      atMs: Date.now() - 7 * 60_000,
      read: false,
    },
    {
      id: "n-2",
      topicLabelEn: "Vehicle problem",
      topicLabelAr: "مشكلة في المركبة",
      body: "A replacement van is waiting at the hub.",
      atMs: Date.now() - 48 * 60_000,
      read: true,
    },
  ],
};
