import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as source from './data-source/workflow-gaps';
import type { StageBindingChange, WorkflowScopeRef, WorkflowStageBinding } from './data-source/workflow-gaps';

const POLL_MS = 10_000;
const CHANGED_LISTS = [
  'workflow_bindings',
  'workflow_binding_directory',
  'workflow_templates',
  'workflow_template_directory',
];

export function useWorkflowRunOutput(runId: string) {
  return useQuery({
    queryKey: ['workflow_run_output', runId],
    queryFn: () => source.readWorkflowRunOutput(runId),
    // Only a file that is being made right now is worth asking about again.
    refetchInterval: ({ state }) =>
      !state.error &&
      !state.data?.output_ready &&
      !state.data?.terminal &&
      ['generating', 'bundling'].includes(state.data?.phase ?? '')
        ? POLL_MS
        : false,
  });
}

const stageBindingsKey = (scope: WorkflowScopeRef) =>
  ['workflow_stage_bindings', scope.scopeType, scope.scopeId] as const;

export function useWorkflowStageBindings(scope: WorkflowScopeRef, enabled = true) {
  return useQuery({
    queryKey: stageBindingsKey(scope),
    queryFn: () => source.listWorkflowStageBindings(scope),
    enabled,
  });
}

/** True when this level runs its own workflow. Going back to the default keeps a setting at this level,
 *  so the workflow's own level decides. */
export function isOwnStageBinding(row: WorkflowStageBinding): boolean {
  return (
    row.requested_scope_type !== 'global' &&
    row.is_overridden_at_requested_scope === true &&
    row.workflow_template_scope_type === row.requested_scope_type
  );
}

/** Resolves to true once the list read back after the change shows it. */
export function useChangeWorkflowStageBinding(scope: WorkflowScopeRef) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({ change, row }: { change: StageBindingChange; row: WorkflowStageBinding }) => {
      await source.changeWorkflowStageBinding(change, row, scope);
      for (const resource of CHANGED_LISTS) void client.invalidateQueries({ queryKey: ['list', resource] });
      void client.invalidateQueries({ queryKey: ['settings_resolution', 'workflow_binding_policy'] });
      try {
        const rows = await client.fetchQuery({
          queryKey: stageBindingsKey(scope),
          queryFn: () => source.listWorkflowStageBindings(scope),
          staleTime: 0,
        });
        const saved = rows.find(
          (item) => item.binding_key === row.binding_key && item.stage_key === row.stage_key,
        );
        return Boolean(saved) && isOwnStageBinding(saved!) === (change === 'own');
      } catch {
        return false;
      }
    },
  });
}

export function useWorkflowStartEvents(enabled = true) {
  return useQuery({
    queryKey: ['workflow_start_events'],
    queryFn: () => source.listWorkflowStartEvents(),
    enabled,
  });
}
