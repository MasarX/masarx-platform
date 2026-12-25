import { appendFile, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test, type Page } from "@playwright/test";

const { portalRpcTimingFile } = require("./portal-performance-rpc-timing.cjs") as {
  portalRpcTimingFile: () => string | undefined;
};

type LargestPaint = {
  element: string | null;
  size: number;
  timeMs: number;
  inReadyList: boolean;
  inShipmentRow: boolean;
};

export async function observePortalLargestPaint(page: Page) {
  await page.addInitScript(() => {
    const win = window as Window & { portalLargestPaint?: LargestPaint };
    if (!PerformanceObserver.supportedEntryTypes.includes("largest-contentful-paint")) return;
    new PerformanceObserver((list) => {
      const entry = list.getEntries().at(-1) as
        (PerformanceEntry & { element: Element | null; size: number }) | undefined;
      if (!entry) return;
      const element = entry.element;
      // Identify the element by its DOM position without recording text, IDs or URLs.
      const path: string[] = [];
      for (let node = element; node?.parentElement && path.length < 12; node = node.parentElement) {
        const index = Array.from(node.parentElement.children).indexOf(node) + 1;
        path.unshift(`${node.localName}:nth-child(${index})`);
      }
      win.portalLargestPaint = {
        element: path.join(" > ") || null,
        size: entry.size,
        timeMs: entry.startTime,
        inReadyList: Boolean(element?.closest('[data-testid="portal-resource-ready"]')),
        inShipmentRow: Boolean(element?.closest('[data-testid="portal-resource-table"] tbody tr')),
      };
    }).observe({ type: "largest-contentful-paint", buffered: true });
  });
}

type RpcTiming = { name: string; startedAt: number; durationMs: number; completed: boolean };

async function readRpcTimings(start: number, end: number) {
  const path = portalRpcTimingFile();
  if (!path) return null;
  const data = await readFile(path, "utf8").catch(() => "");
  return data.trim().split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as RpcTiming)
    .filter(({ startedAt }) => startedAt >= start && startedAt <= end)
    .sort((left, right) => left.startedAt - right.startedAt)
    .slice(0, 64)
    .map(({ name, startedAt, durationMs, completed }) => ({
      name, startMs: startedAt - start, durationMs, completed,
    }));
}

export async function reportPortalLoadTiming(page: Page, target: string, start: number, readyMs: number) {
  try {
    const browser = await page.evaluate(() => {
      const lcp = (window as Window & { portalLargestPaint?: LargestPaint }).portalLargestPaint;
      const navigation = performance.getEntriesByType("navigation")[0] as
        PerformanceNavigationTiming | undefined;
      const fcp = performance.getEntriesByName("first-contentful-paint", "paint")[0];
      return {
        navigation: navigation ? {
          responseStartMs: navigation.responseStart,
          responseEndMs: navigation.responseEnd,
          domContentLoadedMs: navigation.domContentLoadedEventEnd,
          loadMs: navigation.loadEventEnd,
        } : null,
        fcpMs: fcp?.startTime ?? null,
        lcp: lcp ?? null,
        populatedList: Boolean(document.querySelector('[data-testid="portal-resource-table"] tbody tr')),
      };
    });
    const rpc = await readRpcTimings(start, start + readyMs);
    const report = { target, readyMs, ...browser, rpc };
    const body = JSON.stringify(report);
    await test.info().attach("portal-page-load-timing", { body, contentType: "application/json" });
    const nightlyReport = process.env.PLAYWRIGHT_JSON_OUTPUT_NAME;
    if (process.env.NIGHTLY_LOCAL_E2E === "1" && nightlyReport) {
      const summary = join(dirname(nightlyReport), "nightly-extended", "summary.txt");
      // The hosted runner creates the artifact directory before the browser suite.
      await appendFile(summary, `[portal-page-load] ${body}\n`);
    }
  } catch {
    // Keep the measured test result if diagnostic output is unavailable.
    console.warn("Portal page load diagnostics unavailable");
  }
}
