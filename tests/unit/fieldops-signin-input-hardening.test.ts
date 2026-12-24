import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const signIn = readFileSync(resolve(__dirname, "../../apps/fieldops/src/mobile-v2-sign-in-screen.tsx"), "utf8");

function input(name: "Email" | "Password" | "Otp") {
  const index = signIn.indexOf(`testID={FIELDOPS_NATIVE_E2E_TEST_IDS.signIn${name}}`);
  expect(index).toBeGreaterThanOrEqual(0);
  return signIn.slice(signIn.lastIndexOf("<TextInput", index), signIn.indexOf("/>", index));
}

test("sign-in inputs retain accessible names and appropriate autofill hints", () => {
  expect(input("Email")).toContain("accessibilityLabel={strings.auth.emailPlaceholder}");
  expect(input("Email")).toContain('autoComplete={method === "password" ? "username" : "email"}');
  expect(input("Email")).toContain('keyboardType="email-address"');
  expect(input("Email")).toContain("spellCheck={false}");

  expect(input("Password")).toContain("accessibilityLabel={strings.auth.passwordPlaceholder}");
  expect(input("Password")).toContain('autoComplete="current-password"');
  expect(input("Password")).toContain("secureTextEntry");
  expect(input("Password")).toContain('autoCapitalize="none"');
  expect(input("Password")).toContain("autoCorrect={false}");
  expect(input("Password")).toContain("spellCheck={false}");

  expect(input("Otp")).toContain("accessibilityLabel={strings.auth.codeLabel}");
  expect(input("Otp")).toContain('autoComplete="one-time-code"');
});

test("sign-in submit exposes its disabled state to touch and assistive technology", () => {
  const index = signIn.indexOf("testID={FIELDOPS_NATIVE_E2E_TEST_IDS.signInSubmit}");
  expect(index).toBeGreaterThanOrEqual(0);
  const submit = signIn.slice(signIn.lastIndexOf("<FxButton", index), signIn.indexOf("</FxButton>", index));
  // FxButton turns this into the disabled state and the muted look; tests/ui/fieldops-sign-in.test.tsx renders it.
  expect(submit).toContain("disabled={!canSubmit}");
});
