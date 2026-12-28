import { describe, expect, it } from 'vitest';
import { isWorkflowPermissionError } from './permission-error';

describe('isWorkflowPermissionError', () => {
  it.each([
    ['Capability denied: system.write to change the steps of an active workflow', true],
    [
      'ui_start_workflow_run_v1 workflow_step_not_allowed: a client or sender cannot use the step task_enqueue',
      true,
    ],
    ['workflow_input_not_allowed: a workflow of a client or sender cannot set this field', true],
    ['network error', false],
  ])('%s', (message, expected) => {
    expect(isWorkflowPermissionError(new Error(message))).toBe(expected);
  });
  it('is false without a message', () => {
    expect(isWorkflowPermissionError(null)).toBe(false);
  });
});
