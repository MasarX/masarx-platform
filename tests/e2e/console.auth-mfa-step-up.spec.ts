import { expect, test } from "@playwright/test";

// This journey is opt-in because it needs a synthetic tenant account whose MFA
// policy is seeded by the test environment. It never uses production credentials.
test("MFA step-up presents an accessible authenticator challenge", async ({
  page,
}) => {
  test.skip(
    !process.env.MFA_E2E_EMAIL || !process.env.MFA_E2E_PASSWORD,
    "MFA_E2E synthetic account is not configured",
  );
  await page.goto("/signin");
  await page.getByLabel("Email").fill(process.env.MFA_E2E_EMAIL!);
  await page.getByLabel("Password").fill(process.env.MFA_E2E_PASSWORD!);
  await page.getByRole("button", { name: /sign in/i }).click();

  const challenge = page.getByTestId("auth-mfa");
  await expect(challenge).toBeVisible();
  await expect(challenge.getByRole("heading", { level: 1 })).toBeVisible();
  await challenge.getByRole("button", { name: "Continue" }).click();
  await expect(
    challenge.getByLabel("Six-digit authenticator code"),
  ).toHaveAttribute("inputmode", "numeric");
  await expect(
    challenge.getByRole("button", { name: /verify/i }),
  ).toBeEnabled();
});
