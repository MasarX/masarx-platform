import { test, expect } from "@playwright/test";
import { loadDemoContext } from "./utils/demo-accounts";
import { getPortalBaseUrl } from "./utils/base-urls";
import { ensureSignedIn } from "./utils/session";
import { isStrictE2EEnv } from "./utils/env";

const demo = loadDemoContext();
const strict = isStrictE2EEnv();

test.describe("audit export jobs", () => {
  test.skip(
    !demo.available && !strict,
    demo.reason ?? "Demo accounts missing.",
  );

  test("Portal exposes the governed asynchronous export controls", async ({
    page,
  }) => {
    const user = demo.users.find((entry) => entry.scope_type === "tenant");
    if (!user) throw new Error("Missing tenant audit fixture");
    await ensureSignedIn({
      page,
      basePath: getPortalBaseUrl(),
      authTestId: "portal-auth-required",
      email: user.email,
      password: demo.password ?? "",
      scopeType: user.scope_type ?? null,
    });
    await page.goto(`${getPortalBaseUrl()}/settings/audit`, {
      waitUntil: "domcontentloaded",
    });
    const panel = page.getByTestId("portal-audit-export");
    await expect(panel).toBeVisible();
    const format = panel.getByRole("combobox");
    await expect(format).toHaveValue("csv");
    await format.selectOption("jsonl");
    await expect(format).toHaveValue("jsonl");
    await expect(panel.getByTestId("portal-audit-export-submit")).toBeEnabled();
  });
});
