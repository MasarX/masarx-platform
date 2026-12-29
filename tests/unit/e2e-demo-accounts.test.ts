const mockSignInWithPassword = jest.fn();
const mockSignOut = jest.fn();
const mockCreateClient = jest.fn();
const mockExistsSync = jest.fn();
const mockReadFileSync = jest.fn();
// demo-accounts loads this isolation-guarded fs object again after jest.resetModules().
const guardedFs = require("fs");
const actualReadFileSync = guardedFs.readFileSync;
jest.spyOn(guardedFs, "existsSync").mockImplementation((...args: unknown[]) => mockExistsSync(...args));
jest.spyOn(guardedFs, "readFileSync").mockImplementation((...args: unknown[]) => mockReadFileSync(...args));

jest.mock("@supabase/supabase-js", () => ({
  ...jest.requireActual("@supabase/supabase-js"),
  createClient: (...args: unknown[]) => mockCreateClient(...args),
}));

function configureManifest(password = "EXAMPLE_PASSWORD") {
  const manifestPath = `${process.cwd()}\\tmp\\demo-accounts.json`;
  mockExistsSync.mockImplementation((target: string) => {
    const normalized = String(target || "").replace(/\//g, "\\").toLowerCase();
    return normalized.endsWith("\\tmp\\demo-accounts.json");
  });
  mockReadFileSync.mockImplementation((target: string, encoding?: string) => {
    const normalized = String(target || "").replace(/\//g, "\\").toLowerCase();
    if (normalized.endsWith("\\tmp\\demo-accounts.json")) {
      return JSON.stringify({
        mode: "persistent",
        password,
        users: [{ email: "synthetic-user@demo.local", scope_type: "platform" }],
      });
    }
    return actualReadFileSync(target, encoding as BufferEncoding | undefined);
  });
  return manifestPath;
}

async function loadDemoAccountsModule() {
  jest.resetModules();
  jest.doMock("../e2e/utils/env", () => ({
    loadE2EEnv: jest.fn(),
    getSupabaseUrl: () => "http://127.0.0.1:54321",
    getSupabaseAnonKey: () => "anon-key",
    getSupabaseDbSchema: () => "api",
  }));
  return require("../e2e/utils/demo-accounts");
}

describe("e2e demo account password resolution", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:54321",
      NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon-key",
      DEMO_PASSWORD: "EXAMPLE_PASSWORD",
    };
    mockCreateClient.mockReset();
    mockSignInWithPassword.mockReset();
    mockSignOut.mockReset().mockResolvedValue(undefined);
    mockExistsSync.mockReset();
    mockReadFileSync.mockReset();
    mockCreateClient.mockImplementation(() => ({
      auth: {
        signInWithPassword: mockSignInWithPassword,
        signOut: mockSignOut,
      },
    }));
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  test("does not reprovision demo accounts on transient auth failures", async () => {
    configureManifest("EXAMPLE_PASSWORD");
    mockSignInWithPassword.mockResolvedValue({
      data: { session: null },
      error: { message: "fetch failed", code: "ECONNRESET", status: 503 },
    });

    const { resolveUsableDemoPassword } = await loadDemoAccountsModule();

    await expect(
      resolveUsableDemoPassword({
        email: "synthetic-user@demo.local",
        password: "EXAMPLE_PASSWORD",
      }),
    ).rejects.toThrow(/fetch failed/i);
  });

  test("fails closed on invalid-credential failures and points to the synthetic browser-role seeder", async () => {
    configureManifest("EXAMPLE_PASSWORD");
    mockSignInWithPassword.mockResolvedValue({
      data: { session: null },
      error: {
        message: "Invalid login credentials",
        code: "invalid_credentials",
        status: 400,
      },
    });

    const { resolveUsableDemoPassword } = await loadDemoAccountsModule();

    await expect(
      resolveUsableDemoPassword({
        email: "synthetic-user@demo.local",
        password: "EXAMPLE_PASSWORD",
      }),
    ).rejects.toThrow(/rejected.*scripts\/ci\/nightly-local\.cjs/i);
    expect(mockSignInWithPassword).toHaveBeenCalledTimes(1);
  });

  test("retries typed SDK fetch errors with opaque messages and recovers within the existing budget", async () => {
    configureManifest();
    const { AuthRetryableFetchError } = jest.requireActual("@supabase/supabase-js");
    mockSignInWithPassword
      .mockResolvedValueOnce({ data: { session: null }, error: new AuthRetryableFetchError("{}", 0) })
      .mockResolvedValueOnce({ data: { session: {} }, error: null });
    const { resolveUsableDemoPassword } = await loadDemoAccountsModule();
    await expect(resolveUsableDemoPassword({ email: "synthetic-user@demo.local", password: "EXAMPLE_PASSWORD" }))
      .resolves.toBe("EXAMPLE_PASSWORD");
    expect(mockSignInWithPassword).toHaveBeenCalledTimes(2);
    expect(mockSignOut).toHaveBeenCalledTimes(2);
  });

  test("exhausts only three attempts for typed opaque SDK fetch errors without reprovisioning", async () => {
    configureManifest();
    const { AuthRetryableFetchError } = jest.requireActual("@supabase/supabase-js");
    mockSignInWithPassword.mockResolvedValue({ data: { session: null }, error: new AuthRetryableFetchError("{}", 0) });
    const { resolveUsableDemoPassword } = await loadDemoAccountsModule();
    await expect(resolveUsableDemoPassword({ email: "synthetic-user@demo.local", password: "EXAMPLE_PASSWORD" }))
      .rejects.toThrow("{} [class=AuthRetryableFetchError status=0 code=none]");
    expect(mockSignInWithPassword).toHaveBeenCalledTimes(3);
    expect(mockSignOut).toHaveBeenCalledTimes(3);
  });

  test("fails closed for unknown opaque errors, without retrying or exposing arbitrary metadata", async () => {
    configureManifest();
    mockSignInWithPassword.mockResolvedValue({ data: { session: null }, error: { message: "{}", name: "private-value", code: "private-value", status: 0 } });
    const { resolveUsableDemoPassword } = await loadDemoAccountsModule();
    await expect(resolveUsableDemoPassword({ email: "synthetic-user@demo.local", password: "EXAMPLE_PASSWORD" }))
      .rejects.toThrow("{} [class=unclassified status=0 code=unclassified]");
    expect(mockSignInWithPassword).toHaveBeenCalledTimes(1);
  });

  test("propagates a cancelled capability lookup to the demo auth request", async () => {
    configureManifest();
    mockSignInWithPassword.mockResolvedValue({ data: { session: {} }, error: null });
    const fetch = jest.spyOn(globalThis, "fetch").mockResolvedValue({} as Response);
    const controller = new AbortController();
    const { resolveUsableDemoPassword } = await loadDemoAccountsModule();

    await expect(resolveUsableDemoPassword({
      email: "synthetic-user@demo.local",
      password: "EXAMPLE_PASSWORD",
      signal: controller.signal,
    })).resolves.toBe("EXAMPLE_PASSWORD");

    const options = mockCreateClient.mock.calls[0]?.[2] as {
      global?: { fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> };
    } | undefined;
    expect(options?.global?.fetch).toEqual(expect.any(Function));
    await options!.global!.fetch!("http://127.0.0.1:54321/auth/v1/token", {});
    expect(fetch.mock.calls[0]?.[1]).toEqual(expect.objectContaining({ signal: controller.signal }));
    fetch.mockRestore();
  });

  test("stops before probing credentials when a capability lookup is already cancelled", async () => {
    configureManifest();
    const controller = new AbortController();
    controller.abort();
    const { resolveUsableDemoPassword } = await loadDemoAccountsModule();

    await expect(resolveUsableDemoPassword({
      email: "synthetic-user@demo.local",
      password: "EXAMPLE_PASSWORD",
      signal: controller.signal,
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(mockCreateClient).not.toHaveBeenCalled();
  });

  test("cancels a retry backoff when the capability lookup is aborted", async () => {
    configureManifest();
    const controller = new AbortController();
    const abortSignal = AbortSignal.timeout(10);
    abortSignal.addEventListener("abort", () => controller.abort(), { once: true });
    mockSignInWithPassword.mockResolvedValue({
      data: { session: null },
      error: { message: "fetch failed", code: "ECONNRESET", status: 503 },
    });
    const { resolveUsableDemoPassword } = await loadDemoAccountsModule();

    await expect(resolveUsableDemoPassword({
      email: "synthetic-user@demo.local",
      password: "EXAMPLE_PASSWORD",
      signal: controller.signal,
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(mockSignInWithPassword).toHaveBeenCalledTimes(1);
  });
});
