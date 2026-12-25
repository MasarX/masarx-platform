// _trace-timeline.ts: places each recorded step on one time axis.
import type { UiTraceObservabilityEvent } from '@/types/domain';

export interface TimelineRow {
  ev: UiTraceObservabilityEvent;
  /** Milliseconds after the first step. */
  startMs: number;
  /** `metadata.duration_ms`, or 0 when it was not recorded. */
  durMs: number;
}

export function buildTimeline(events: UiTraceObservabilityEvent[]): {
  rows: TimelineRow[];
  totalMs: number;
} {
  const time = (event: UiTraceObservabilityEvent) => new Date(event.event_time).getTime();
  const sorted = [...events].sort((a, b) => time(a) - time(b));
  const rows = sorted.map((ev) => {
    const duration = ev.metadata?.duration_ms;
    return {
      ev,
      startMs: time(ev) - time(sorted[0]!),
      durMs: typeof duration === 'number' ? duration : 0,
    };
  });
  return { rows, totalMs: rows.reduce((max, row) => Math.max(max, row.startMs + row.durMs), 0) };
}
