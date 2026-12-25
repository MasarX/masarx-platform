import type { UiShipmentTimelineEvent } from "@masarx/api";

const text = (value: unknown) =>
  typeof value === "string" ? value.trim() : "";

/** What people did to the shipment and what we sent out, apart from what the system recorded about itself. */
export function splitHistory(events: UiShipmentTimelineEvent[]) {
  const sorted = [...events].sort(
    (a, b) => Date.parse(b.event_time) - Date.parse(a.event_time),
  );
  const isMain = (event: UiShipmentTimelineEvent) =>
    event.event_source === "shipment_action" ||
    event.event_source === "outbound_communication";
  return {
    main: sorted.filter(isMain),
    system: sorted.filter((event) => !isMain(event)),
  };
}

/** Words somebody wrote. The server repeats the event code when nobody wrote any; a code is never a note. */
export function noteOf(event: UiShipmentTimelineEvent): string {
  const note = text(event.metadata?.notes) || text(event.summary);
  return /\s/.test(note) ? note : "";
}

/** The newest movement of the shipment; messages and paperwork do not count. */
export function latestNote(
  events: UiShipmentTimelineEvent[],
): UiShipmentTimelineEvent | null {
  const actions = splitHistory(events).main.filter(
    (event) => event.event_source === "shipment_action",
  );
  return (
    actions.find((event) => text(event.metadata?.canonical_status)) ??
    actions[0] ??
    null
  );
}
