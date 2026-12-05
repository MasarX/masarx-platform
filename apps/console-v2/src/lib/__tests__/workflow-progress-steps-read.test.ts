// workflow-progress-steps-read.test.ts — #1612. When a workflow action succeeds
// but the follow-up read of its steps fails, the data source must return
// steps: null ("not loaded") and an unknown duration, never an empty step list
// and 0ms. Same live-RPC substrate mock as data-source-live-substrate.test.ts.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  schema: vi.fn(),
  authGetSession: vi.fn(),
}));

vi.mock('../supabase', () => ({
  getSupabaseClient: () => ({
    schema: mocks.schema,
    rpc: mocks.rpc,
    functions: { invoke: vi.fn() },
    auth: { getSession: mocks.authGetSession },
  }),
  __resetSupabaseClientForTests: vi.fn(),
  rpc: vi.fn(),
}));

const RUN_ID = '00000000-0000-4000-8000-000000161201';

function mockLiveRpc(actionResult: Record<string, unknown>, stepRead: 'fails' | 'loads') {
  mocks.rpc.mockImplementation(async (name: string) => {
    if (name === 'ui_list_resource_v1') {
      return stepRead === 'fails'
        ? { data: null, error: { message: 'synthetic step read failure' } }
        : {
          data: {
            items: [
              { id: 'wfrs-1', step_id: 'step_a', label: 'Step A', status: 'completed', duration_ms: 30 },
              { id: 'wfrs-2', step_id: 'step_b', label: 'Step B', status: 'completed', duration_ms: 12 },
            ],
            total: 2,
          },
          error: null,
        };
    }
    return { data: { workflow_run_id: RUN_ID, ...actionResult }, error: null };
  });
}

describe('workflow progress: step read after a successful action', () => {
  beforeEach(() => {
    vi.resetModules();
    mocks.rpc.mockReset();
    mocks.schema.mockReset();
    mocks.authGetSession.mockReset();
    mocks.schema.mockReturnValue({ rpc: mocks.rpc });
    mocks.authGetSession.mockResolvedValue({ data: { session: { access_token: 'test' } } });
  });

  it('progress_workflow_run keeps the success and returns steps: null with an unknown duration', async () => {
    mockLiveRpc({ workflow_status: 'completed' }, 'fails');
    const ds = await import('../data-source');
    const result = await ds.progress_workflow_run(RUN_ID);

    expect(result.ok).toBe(true);
    expect(result.workflow_status).toBe('completed');
    // On main the failed read became steps: [] and duration_ms: 0.
    expect(result.steps).toBeNull();
    expect(result.duration_ms).toBeNull();
  });

  it('progress_workflow_run keeps the backend duration when only the step read failed', async () => {
    mockLiveRpc({ workflow_status: 'completed', duration_ms: 42 }, 'fails');
    const ds = await import('../data-source');
    const result = await ds.progress_workflow_run(RUN_ID);

    expect(result.steps).toBeNull();
    expect(result.duration_ms).toBe(42);
  });

  it('progress_workflow_run_until_wait_v1 returns steps: null with an unknown duration', async () => {
    mockLiveRpc({ workflow_status: 'in_progress' }, 'fails');
    const ds = await import('../data-source');
    const result = await ds.progress_workflow_run_until_wait_v1(RUN_ID);

    expect(result.workflow_status).toBe('in_progress');
    expect(result.steps).toBeNull();
    expect(result.duration_ms).toBeNull();
  });

  it('a loaded step read still returns its steps and their summed duration', async () => {
    mockLiveRpc({ workflow_status: 'completed' }, 'loads');
    const ds = await import('../data-source');
    const result = await ds.progress_workflow_run(RUN_ID);

    expect(result.steps?.map((step) => step.step_id)).toEqual(['step_a', 'step_b']);
    expect(result.duration_ms).toBe(42);
  });
});
