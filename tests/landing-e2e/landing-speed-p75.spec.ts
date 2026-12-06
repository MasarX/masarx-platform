import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { measureSpeed } from "../speed-e2e/measure-speed";

const EVIDENCE_DIR = process.env.SPEED_EVIDENCE_DIR || join("test-results", "speed-evidence");

measureSpeed(
  "landing-speed-p75",
  ["/", "/track/"],
  async (page, route) => {
    await expect(page.locator("html")).toHaveAttribute("data-motion", "off");
    const main = page.getByRole("main");

    if (route === "/track/") {
      // The hosted static build leaves the tracking endpoint unset.
      await expect(main.getByRole("searchbox", { name: "Tracking or order reference", exact: true })).toBeVisible();
      await expect(main.getByRole("button", { name: "Continue", exact: true })).toBeVisible();
      return;
    }

    await expect(page.getByRole("navigation", { name: "Primary", exact: true })).toBeVisible();
    await expect(page.locator("[data-lang-toggle]")).toBeVisible();
    await expect(page.locator("[data-theme-toggle]")).toBeVisible();
    const heroActions = main.locator(".hero-ctas");
    await expect(heroActions.getByRole("link", { name: "Contact sales", exact: true })).toBeVisible();
    await expect(heroActions.getByRole("link", { name: "See how it works", exact: true })).toBeVisible();
  },
  {
    lcpTimeoutMs: 15_000,
    writeEvidence({ screen, route, viewport, runs, p75, budget, limit }) {
      const slug = route.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "") || "root";
      mkdirSync(EVIDENCE_DIR, { recursive: true });
      writeFileSync(
        join(EVIDENCE_DIR, `speed--${slug}.json`),
        JSON.stringify(
          {
            screen,
            route,
            viewport: `${viewport.width}x${viewport.height}`,
            runs,
            p75,
            budget,
            limit,
            measuredAt: new Date().toISOString(),
          },
          null,
          2,
        ),
      );
    },
  },
);
