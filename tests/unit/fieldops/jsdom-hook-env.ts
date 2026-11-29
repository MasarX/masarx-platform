// The FieldOps unit tests run in the node environment. A test that must
// render a hook across re-renders installs a jsdom window for itself with
// this helper and restores the globals afterwards. Modules that read
// `window` when they load (React DOM, React Query) must be required after
// the call, so it also resets the module registry. The FieldOps app pins its
// own React copy, which CI installs beside the root one; hooks only work when
// the app code and the renderer share one copy, so that copy maps to the root.

export function installJsdomForHooks(): () => void {
  const { JSDOM } = require("jsdom") as typeof import("jsdom");
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  const g = globalThis as Record<string, unknown>;
  const keys = ["window", "document", "IS_REACT_ACT_ENVIRONMENT"] as const;
  const saved = keys.map((key) => [key, g[key]] as const);
  Object.assign(g, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  // Testing Library would otherwise register afterEach hooks from inside a test.
  process.env.RTL_SKIP_AUTO_CLEANUP = "true";
  jest.resetModules();
  try {
    const appReact = require.resolve("../../../apps/fieldops/node_modules/react");
    jest.doMock(appReact, () => require("react"));
  } catch {
    // No app copy installed: the app already resolves the root React.
  }
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete g[key];
      else g[key] = value;
    }
    delete process.env.RTL_SKIP_AUTO_CLEANUP;
    dom.window.close();
  };
}
