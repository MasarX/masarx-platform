// Run files, own workflow versions and the business actions that can start a workflow.
import { liveRpc, seed, sleep } from '../data-source';

/** The fields the run panel uses from ui_get_workflow_run_output_status_v1. */
export interface WorkflowRunOutput {
  workflow_run_id: string;
  workflow_status?: string | null;
  phase?: string | null;
  output_ready?: boolean | null;
  terminal?: boolean | null;
  failure_reason?: string | null;
  pending_count?: number | null;
  ready_count?: number | null;
  fresh_expected_count?: number | null;
  fresh_ready_count?: number | null;
  fresh_failed_count?: number | null;
  function_total_ms?: number | null;
  status_checked_at?: string | null;
}

export interface WorkflowScopeRef {
  scopeType: string;
  scopeId: string | null;
}

export interface WorkflowStageBinding extends Record<string, unknown> {
  binding_key: string;
  binding_label?: string | null;
  stage_key: string;
  stage_label?: string | null;
  requested_scope_type?: string | null;
  resolved_scope_type?: string | null;
  is_overridden_at_requested_scope?: boolean | null;
  stage_value?: { enabled?: boolean } | null;
  workflow_template_id?: string | null;
  workflow_template_name?: string | null;
  workflow_template_scope_type?: string | null;
}

export interface WorkflowStartEvent extends Record<string, unknown> {
  binding_key: string;
  configurability_status: string;
  registered_stage_count: number;
}

export type StageBindingChange = 'own' | 'default';

function seedRows<T>(key: string): T[] {
  return ((seed as Record<string, unknown>)[key] as T[] | undefined) ?? [];
}

const own = new Set<string>();
const stageKey = (row: Pick<WorkflowStageBinding, 'binding_key' | 'stage_key'>) =>
  `${row.binding_key}/${row.stage_key}`;

export async function readWorkflowRunOutput(runId: string): Promise<WorkflowRunOutput> {
  const live = await liveRpc<WorkflowRunOutput>('ui_get_workflow_run_output_status_v1', {
    p_workflow_run_id: runId,
    p_output_url_paths: null,
  });
  if (live) {
    if (!live.data) throw new Error('ui_get_workflow_run_output_status_v1 returned nothing');
    return live.data;
  }
  await sleep(40);
  const run = seedRows<{ id: string; status: string }>('workflow_runs').find((row) => row.id === runId);
  if (!run) throw new Error('Run not found');
  const failed = run.status === 'failed';
  const finished = failed || run.status === 'succeeded' || run.status === 'completed';
  return {
    workflow_run_id: runId,
    workflow_status: failed ? 'failed' : finished ? 'completed' : 'in_progress',
    phase: failed ? 'failed' : 'checking',
    output_ready: false,
    terminal: finished,
    failure_reason: finished && !failed ? 'workflow completed without output URL' : null,
    status_checked_at: new Date().toISOString(),
  };
}

export async function listWorkflowStageBindings(scope: WorkflowScopeRef): Promise<WorkflowStageBinding[]> {
  const live = await liveRpc<{ items?: WorkflowStageBinding[] }>('ui_list_workflow_bindings_v1', {
    p_scope_type: scope.scopeType,
    p_scope_id: scope.scopeId,
  });
  if (live) return Array.isArray(live.data?.items) ? live.data.items : [];
  await sleep(40);
  return seedRows<WorkflowStageBinding>('workflow_stage_bindings').map((row) => ({
    ...row,
    requested_scope_type: scope.scopeType,
    ...(own.has(stageKey(row)) && {
      is_overridden_at_requested_scope: true,
      resolved_scope_type: scope.scopeType,
      stage_value: { enabled: true },
      workflow_template_scope_type: scope.scopeType,
    }),
  }));
}

/** Copies the workflow for this scope, or puts the inherited one back. */
export async function changeWorkflowStageBinding(
  change: StageBindingChange,
  row: Pick<WorkflowStageBinding, 'binding_key' | 'stage_key'>,
  scope: WorkflowScopeRef,
): Promise<void> {
  const live = await liveRpc<{ ok?: boolean; error?: { code?: string } }>(
    change === 'own' ? 'ui_workflow_binding_clone_override_v1' : 'ui_workflow_binding_reset_override_v1',
    {
      p_binding_key: row.binding_key,
      p_stage_key: row.stage_key,
      p_scope_type: scope.scopeType,
      p_scope_id: scope.scopeId,
    },
  );
  if (live) {
    if (live.data?.ok !== true) throw new Error(live.data?.error?.code ?? 'The change was refused');
    return;
  }
  await sleep(40);
  if (change === 'own') own.add(stageKey(row));
  else own.delete(stageKey(row));
}

export async function listWorkflowStartEvents(): Promise<WorkflowStartEvent[]> {
  const live = await liveRpc<WorkflowStartEvent[]>('ui_list_workflow_events_v1');
  if (live) return Array.isArray(live.data) ? live.data : [];
  await sleep(40);
  return seedRows<WorkflowStartEvent>('workflow_start_events');
}
