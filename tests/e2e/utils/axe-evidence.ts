import { expect, test } from "@playwright/test";
import type AxeBuilder from "@axe-core/playwright";

export async function expectNoAxeViolations(builder: AxeBuilder, surface?: string) {
  const { violations } = await test.step("Axe scan", () => builder.analyze());
  await test.info().attach("axe-violations", {
    body: JSON.stringify(violations.map(({ id, impact, nodes }) => ({
      id,
      impact: impact ?? null,
      nodeCount: nodes.length,
    }))),
    contentType: "application/json",
  });
  await test.step("Axe assertion", () => {
    // Keep panel rule IDs and targets at the start of the bounded job log.
    const ruleIds = violations.map((violation) => violation.id).join(",");
    const targets = violations
      .flatMap((violation) => violation.nodes.map((node) => node.target.join(" ")))
      .join(" | ");
    expect(violations, surface ? `axe ${surface}: ${ruleIds} @ ${targets}` : undefined).toEqual([]);
  });
}
