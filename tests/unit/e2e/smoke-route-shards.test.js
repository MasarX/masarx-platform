const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

function loadTsModule(relPath, mocks = {}) {
  const source = fs.readFileSync(path.resolve(__dirname, relPath), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText;
  const mod = { exports: {} };
  const customRequire = (specifier) => {
    if (specifier in mocks) return mocks[specifier];
    throw new Error(`Unexpected require ${specifier} in ${relPath}`);
  };
  new Function("exports", "require", "module", compiled)(
    mod.exports,
    customRequire,
    mod,
  );
  return mod.exports;
}

const { partitionRoutesIntoShards, runBoundedRouteSweep } = loadTsModule(
  "../../e2e/utils/smoke-route-shards.ts",
);

const { waitForWorkflowTestRunOutcome } = loadTsModule(
  "../../e2e/utils/workflow-studio.ts",
  {
    "@playwright/test": { expect: () => {} },
    "./mutations": {},
    "./portal-list": {},
    "./mutation-manifest": {},
    "../../../packages/config/messages/en.json": {},
    "../../../packages/config/messages/ar.json": {},
  },
);

describe("smoke-route-shards", () => {
  test("partitions every route across shards without drops or duplicates", () => {
    const routes = Array.from({ length: 19 }, (_, index) => `/route-${index}`);
    const shards = partitionRoutesIntoShards(routes, 6);
    expect(shards).toHaveLength(6);
    expect(shards.map((shard) => shard.length)).toEqual([4, 3, 3, 3, 3, 3]);
    expect(shards.flat().sort()).toEqual([...routes].sort());
  });

  test("rejects invalid shard counts", () => {
    expect(() => partitionRoutesIntoShards(["/"], 0)).toThrow();
    expect(() => partitionRoutesIntoShards(["/"], 1.5)).toThrow();
  });

  test("sweeps all items within the concurrency bound", async () => {
    const items = Array.from({ length: 12 }, (_, index) => index);
    let active = 0;
    let peak = 0;
    const visited = [];
    const pendingReleases = [];

    const sweepPromise = runBoundedRouteSweep(items, 3, async (item) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => {
        pendingReleases.push(resolve);
      });
      visited.push(item);
      active -= 1;
    });

    while (visited.length < items.length) {
      await Promise.resolve();
      expect(active).toBeLessThanOrEqual(3);
      const release = pendingReleases.shift();
      if (release) release();
    }

    await sweepPromise;
    expect(peak).toBe(3);
    expect(visited.sort((a, b) => a - b)).toEqual(items);
  });

  test("propagates the first route failure cleanly", async () => {
    await expect(
      runBoundedRouteSweep(["/ok-1", "/boom", "/ok-2"], 2, async (route) => {
        if (route === "/boom") throw new Error("route failed");
      }),
    ).rejects.toThrow("route failed");
  });

  test("balances large Console route and registry sweeps across shards with zero loss", () => {
    const routes = Array.from({ length: 867 }, (_, index) => `/console/route-${index}`);
    const routeShards = partitionRoutesIntoShards(routes, 12);
    expect(routeShards).toHaveLength(12);
    expect(Math.max(...routeShards.map((s) => s.length)) - Math.min(...routeShards.map((s) => s.length))).toBeLessThanOrEqual(1);
    expect(new Set(routeShards.flat()).size).toBe(routes.length);

    const resources = Array.from({ length: 244 }, (_, index) => `resource_${index}`);
    const registryShards = partitionRoutesIntoShards(resources, 16);
    expect(registryShards).toHaveLength(16);
    expect(Math.max(...registryShards.map((s) => s.length)) - Math.min(...registryShards.map((s) => s.length))).toBeLessThanOrEqual(1);
    expect(new Set(registryShards.flat()).size).toBe(resources.length);
  });
});

describe("waitForWorkflowTestRunOutcome", () => {
  const modalWithAlert = (waitFor) => ({
    getByRole: (role) => {
      expect(role).toBe("alert");
      return { first: () => ({ waitFor }) };
    },
  });

  test("returns refused immediately when the modal surfaces an access refusal alert", async () => {
    const page = {
      waitForURL: () => new Promise(() => {}),
    };
    const modal = modalWithAlert(() => Promise.resolve());
    const outcome = await waitForWorkflowTestRunOutcome({
      page,
      modal,
      timeoutMs: 5000,
    });
    expect(outcome).toBe("refused");
  });

  test("returns navigated when the page transitions to a workflow run", async () => {
    const page = {
      waitForURL: () => Promise.resolve(),
    };
    const modal = modalWithAlert(() => new Promise(() => {}));
    const outcome = await waitForWorkflowTestRunOutcome({
      page,
      modal,
      timeoutMs: 5000,
    });
    expect(outcome).toBe("navigated");
  });

  test("returns timeout when neither navigation nor alert resolves", async () => {
    const page = {
      waitForURL: () => Promise.reject(new Error("timeout")),
    };
    const modal = modalWithAlert(() => Promise.reject(new Error("timeout")));
    const outcome = await waitForWorkflowTestRunOutcome({
      page,
      modal,
      timeoutMs: 50,
    });
    expect(outcome).toBe("timeout");
  });
});
