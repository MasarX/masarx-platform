import { test } from "@playwright/test";

export function recordConsoleHydration() {
  if (process.env.NIGHTLY_LOCAL_E2E !== "1") return;

  const observations = new Set<string>();
  test.beforeEach(({ page }) => {
    observations.clear();
    page.on("requestfailed", request => {
      const type = request.resourceType();
      if (type !== "script" && type !== "document") return;
      const outcome = request.failure()?.errorText.match(/^net::ERR_[A-Z_]+$/)?.[0] ?? "failed";
      observations.add(`${type} ${new URL(request.url()).pathname} ${outcome}`);
    });
    page.on("response", response => {
      const request = response.request();
      const route = new URL(response.url()).pathname;
      const type = request.resourceType();
      if (type === "document" || (type === "script" && !response.ok()) ||
          (request.method() === "POST" && route.endsWith("/shipment-amend-cancel"))) {
        observations.add(`${type} ${request.method()} ${route} ${response.status()}`);
      }
    });
    page.on("pageerror", error => {
      const detail = error.message.match(/Minified React error #\d+|Hydration failed|ChunkLoadError|Loading chunk [\w-]+ failed/i)?.[0];
      observations.add(`pageerror ${error.name}${detail ? ` ${detail}` : ""}`);
    });
    page.on("console", message => {
      if (message.type() !== "error") return;
      const detail = message.text().match(/script-src|Minified React error #\d+|Hydration failed|ChunkLoadError|Loading chunk [\w-]+ failed/i)?.[0];
      if (detail) observations.add(`console ${detail}`);
    });
  });
  test.afterEach(({}, testInfo) => {
    const cases = [
      "blocks missing required fields before approval and completes a shared-profile import",
      "uses dynamic related-record pickers and row-specific fixes before approval",
      "Console restores access after session cookies are cleared",
      "Console amends a shipment and verifies the saved change",
      "Console soft-cancels an eligible shipment and blocks expired cancellation",
    ];
    if (!cases.includes(testInfo.title)) return;
    const file = testInfo.file.split(/[\\/]/).pop();
    for (const entry of [testInfo.status, ...observations].slice(0, 22)) {
      console.log(`[console-hydration] ${file}:${testInfo.line} ${entry}`);
    }
  });
}
