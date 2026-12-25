import { createRpc } from "../../../../packages/api/src/rpc";

const tooNew = { code: "PGRST303", message: "JWT issued at future", details: null, hint: null };

function rpcReturning(...replies: { data?: unknown; error?: unknown }[]) {
  const call = jest.fn();
  for (const reply of replies) call.mockResolvedValueOnce({ data: null, error: null, ...reply });
  return { call, rpc: createRpc({ rpc: call } as never) };
}

describe("a token the data API refuses as issued in the future", () => {
  beforeAll(() => {
    process.env.MASARX_RPC_RETRY_MIN_DELAY_MS = "0";
    process.env.MASARX_RPC_RETRY_MAX_DELAY_MS = "0";
  });
  afterAll(() => {
    delete process.env.MASARX_RPC_RETRY_MIN_DELAY_MS;
    delete process.env.MASARX_RPC_RETRY_MAX_DELAY_MS;
  });

  it.each([
    ["a read", undefined],
    ["a write", { retries: 0, reportUnconfirmed: true } as const],
  ])("repeats %s with the same arguments", async (_name, options) => {
    const { call, rpc } = rpcReturning({ error: tooNew }, { data: { ok: true } });
    await expect(rpc("ui_context_v1", { p_app: "portal" }, options)).resolves.toEqual({ ok: true });
    expect(call.mock.calls).toEqual([
      ["ui_context_v1", { p_app: "portal" }],
      ["ui_context_v1", { p_app: "portal" }],
    ]);
  });

  it("gives up after two repeats and keeps the original error", async () => {
    const { call, rpc } = rpcReturning({ error: tooNew }, { error: tooNew }, { error: tooNew });
    await expect(rpc("ui_context_v1")).rejects.toBe(tooNew);
    expect(call).toHaveBeenCalledTimes(3);
  });

  it("does not repeat an expired token", async () => {
    const expired = { ...tooNew, message: "JWT expired" };
    const { call, rpc } = rpcReturning({ error: expired });
    await expect(rpc("ui_context_v1")).rejects.toBe(expired);
    expect(call).toHaveBeenCalledTimes(1);
  });
});
