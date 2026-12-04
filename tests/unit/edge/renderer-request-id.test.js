const { waitForCompletedBundleRun } = require('../../integration/workflows/helpers/label-print-helpers');

test.each([
  ['execute_async', 17],
  ['execute_async', -17],
  ['bundle_async', 17],
  ['bundle_async', -17],
])('the label print workflow polls %s receipt %s', async (kind, requestId) => {
  const workflowRunId = '00000000-0000-4000-8000-000000000001';
  let readRun = false;
  const client = {
    query: jest.fn(async (sql, params) => {
      if (sql.includes('progress_workflow_run_until_wait_v1')) return { rows: [{ progress: { status: 'waiting' } }] };
      if (sql.includes('check_async_response')) {
        expect(params).toEqual([requestId]);
        return { rows: [{ response: { completed: true, status: 200 } }] };
      }
      if (sql.includes('run_outbound_worker')) return { rows: [] };
      if (sql.includes('FROM workflow_runs')) {
        const row = readRun
          ? { workflow_status: 'completed', context: { label_print: { bundle_response: { bundle_id: 'bundle', file_path: 'bundle.pdf' } } } }
          : { workflow_status: 'in_progress', context: { label_print: { [kind]: { request_id: requestId } } } };
        readRun = true;
        return { rows: [row] };
      }
      throw new Error('Unexpected label print query');
    }),
  };

  const result = await waitForCompletedBundleRun({
    client, workflowRunId, maxAttempts: 1, settleAttempts: 0, sleepMs: 0, dispatchApiCallerBatchEnabled: false,
  });

  expect(result.asyncReceipt).toEqual({ kind, completed: true, status: 200, error_class: null });
});
