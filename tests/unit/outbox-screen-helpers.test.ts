/** Verify branded empty-state copy and dead-entry detection. */

import * as fs from "fs";
import * as path from "path";

import { AR_STRINGS, EN_STRINGS } from "../../apps/fieldops/src/i18n";
import {
  OUTBOX_EMPTY_STATE_DESCRIPTION,
  OUTBOX_EMPTY_STATE_TITLE,
  hasDeadEntries,
} from "../../apps/fieldops/src/screens/outbox-screen-helpers";

describe("OutboxScreen — branded empty-state copy", () => {
  test("title and description are short, branded, and human-readable", () => {
    expect(OUTBOX_EMPTY_STATE_TITLE).toBe("All caught up");
    expect(OUTBOX_EMPTY_STATE_DESCRIPTION).toBe(
      "Actions you take offline appear here until synced."
    );
    expect(OUTBOX_EMPTY_STATE_TITLE.length).toBeLessThanOrEqual(40);
    expect(OUTBOX_EMPTY_STATE_DESCRIPTION.length).toBeLessThanOrEqual(120);
  });

  test("OutboxScreen.tsx wires the branded copy through <EmptyState />", () => {
    const screenSrc = fs.readFileSync(
      path.resolve(__dirname, "../../apps/fieldops/src/screens/OutboxScreen.tsx"),
      "utf8"
    );
    expect(screenSrc).toMatch(/<EmptyState\b/);
    expect(screenSrc).toContain("OUTBOX_EMPTY_STATE_TITLE");
    expect(screenSrc).toContain("OUTBOX_EMPTY_STATE_DESCRIPTION");
    expect(screenSrc).toContain('testID="mobile-outbox-empty-state"');
    // Regression guard: the prior plain `<Text>{i18nStrings.outbox.empty}</Text>`
    // empty fallback must be gone.
    expect(screenSrc).not.toMatch(/i18nStrings\.outbox\.empty\s*\}/);
  });
});

describe("hasDeadEntries — Clear-dead button gating", () => {
  test("returns false for an empty list", () => {
    expect(hasDeadEntries([])).toBe(false);
  });

  test("returns false when no entry has status 'dead'", () => {
    expect(
      hasDeadEntries([
        { status: "queued" },
        { status: "in_flight" },
        { status: "failed" },
      ])
    ).toBe(false);
  });

  test("returns true when at least one entry has status 'dead'", () => {
    expect(
      hasDeadEntries([
        { status: "queued" },
        { status: "dead" },
        { status: "failed" },
      ])
    ).toBe(true);
  });

  test("tolerates null / undefined / non-array input (defensive)", () => {
    expect(hasDeadEntries(null)).toBe(false);
    expect(hasDeadEntries(undefined)).toBe(false);
    expect(hasDeadEntries("not-an-array" as unknown as never)).toBe(false);
  });

  test("ignores entries with missing/invalid status field", () => {
    expect(
      hasDeadEntries([
        { status: null },
        { status: undefined },
        {} as { status?: string },
      ])
    ).toBe(false);
  });

  test("OutboxScreen.tsx renders localized Clear-dead conditionally on showClearDead", () => {
    const screenSrc = fs.readFileSync(
      path.resolve(__dirname, "../../apps/fieldops/src/screens/OutboxScreen.tsx"),
      "utf8"
    );
    expect(screenSrc).toContain("hasDeadEntries(entries)");
    // Conditional render guard around the localized Clear-dead Pressable.
    expect(screenSrc).toMatch(/\{showClearDead\s*\?[\s\S]*copy\.clearDead[\s\S]*:\s*null\}/);
    expect(EN_STRINGS.outbox.clearDead).toBe("Clear dead");
    expect(AR_STRINGS.outbox.clearDead).toMatch(/\p{Script=Arabic}/u);
  });
});
