// _event-status.ts: tells which recorded events are problems.

export interface EventOutcome {
  event_type?: unknown;
  status?: unknown;
  error_reason?: unknown;
}

/** True when the record itself says it failed: its status, its error, or its own name. */
export function isFailedEvent(event: EventOutcome): boolean {
  return (
    event.status === 'failed' ||
    event.status === 'error' ||
    Boolean(event.error_reason) ||
    /(^|[._])failed$/.test(String(event.event_type ?? ''))
  );
}
