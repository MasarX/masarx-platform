import { normalizeWorkflowRunLogSteps } from "../../../../../packages/ui/src/workflow-run-logs-model";
import { buildBatchReplayPayload, buildReplayPayload, resolveReplayIssueSteps } from "../../../../../packages/ui/src/workflow-run-replay";

const record = (value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

/** The input a new run gets: the old run's own input where it is readable, marked with the run and steps it replaces. */
export function againInput(run: Record<string, unknown>, steps: Record<string, unknown>[]): Record<string, unknown> {
  const runId = String(run.id ?? "");
  const base = record(run.payload) ?? record(run.request_payload) ?? record(run.context) ?? {};
  const failed = resolveReplayIssueSteps(normalizeWorkflowRunLogSteps(steps), {
    workflowTemplateId: String(run.workflow_template_id ?? ""),
    workflowRunId: runId,
  });
  if (!failed.length) return base;
  return failed.length === 1 ? buildReplayPayload(base, failed[0]!, runId) : buildBatchReplayPayload(base, failed, runId);
}
