import { text, type Rec } from "./data";

export type TraceEvent = {
  id: string;
  kind: "step" | "event" | "change" | "run";
  time: string;
  /** Step, workflow or event code; the screen turns it into words. */
  code: string;
  status: string;
  resourceType: string;
  resourceId: string;
  note: string;
  problem: boolean;
  raw: Rec;
};

const PROBLEM = /^(failed|error|timed_out|timeout|rejected|dead_letter|undelivered)$/;
/** Notes the system writes on every record say nothing; codes and sentences people wrote are kept. */
const EMPTY_NOTE = "Workflow decision recorded";

export const slug = (...parts: unknown[]) =>
  parts.map(text).filter(Boolean).join("_").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/_v\d+$/, "");

/** The trace arrives as three lists; people read it as one, oldest first. */
export function mergeTrace(trace: { observability_events?: unknown; domain_events?: unknown; workflow_runs?: unknown } | null | undefined): TraceEvent[] {
  const list = (value: unknown) => (Array.isArray(value) ? (value as Rec[]) : []);
  const events: TraceEvent[] = [
    ...list(trace?.workflow_runs).map((run) => ({
      id: `run-${text(run.id)}`,
      kind: "run" as const,
      time: text(run.started_at) || text(run.created_at),
      code: text(run.workflow_template_id),
      status: text(run.workflow_status),
      resourceType: "workflow_run",
      resourceId: text(run.id),
      note: text(run.failure_reason) || text(run.last_error),
      problem: PROBLEM.test(text(run.workflow_status)),
      raw: run,
    })),
    ...list(trace?.observability_events).map((event) => {
      const metadata = (event.metadata ?? {}) as Rec;
      const inputs = (metadata.decision_inputs ?? {}) as Rec;
      const point = text(metadata.decision_point);
      const step = point === "step_decision" ? text(inputs.operation_name) || text(inputs.handler_key) : "";
      const reason = text(metadata.decision_reason);
      return {
        id: `event-${text(event.event_id)}`,
        kind: step ? ("step" as const) : ("event" as const),
        time: text(event.event_time),
        code: step || slug(event.event_type, point),
        status: text(event.status),
        resourceType: text(event.resource_type),
        resourceId: text(event.resource_id),
        note: reason === EMPTY_NOTE ? "" : reason,
        problem: PROBLEM.test(text(event.status)),
        raw: event,
      };
    }),
    ...list(trace?.domain_events).map((event) => ({
      id: `change-${text(event.id)}`,
      kind: "change" as const,
      time: text(event.created_at),
      code: slug(event.event_type),
      // The stored status says whether other parts of the system have read the change; the change itself is done.
      status: event.error_reason || PROBLEM.test(text(event.status)) ? text(event.status) : "processed",
      resourceType: text(event.resource_type),
      resourceId: text(event.resource_id),
      note: text(event.error_reason),
      problem: PROBLEM.test(text(event.status)) || Boolean(text(event.error_reason)),
      raw: event,
    })),
  ];
  // Array.sort is stable, so a run stays above the steps recorded in the same moment.
  return events.sort((a, b) => a.time.localeCompare(b.time));
}
