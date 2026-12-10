import { expect, test } from "@playwright/test";
import type AxeBuilder from "@axe-core/playwright";

export async function expectNoAxeViolations(builder: AxeBuilder) {
  const { violations } = await test.step("Axe scan", () => builder.analyze());
  await test.info().attach("axe-violations", {
    body: JSON.stringify(violations.map(({ id, impact, nodes }) => ({
      id,
      impact: impact ?? null,
      nodeCount: nodes.length,
    }))),
    contentType: "application/json",
  });
  await test.step("Axe assertion", () => expect(violations).toEqual([]));
}
