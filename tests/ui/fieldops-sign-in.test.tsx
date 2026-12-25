/** @jest-environment jsdom */
// The FieldOps sign-in, rendered: every method the build offers, its errors, the
// language switch and the driver sign-up link. Synthetic accounts only.
import React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AR_STRINGS, EN_STRINGS } from "../../apps/fieldops/src/i18n";
import { normalizeMobileDisplayPolicy } from "../../apps/fieldops/src/mobile-shell-display";
import { SignInScreen } from "../../apps/fieldops/src/mobile-v2-sign-in-screen";

jest.mock("react-native", () => {
  const web = jest.requireActual("react-native-web");
  return {
    ...web,
    Alert: { alert: jest.fn() },
    Linking: { canOpenURL: jest.fn(async () => true), openURL: jest.fn(async () => true) },
  };
}, { virtual: true });
jest.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}), { virtual: true });
jest.mock("expo-constants", () => ({ __esModule: true, default: { expoConfig: { version: "1.2.3" } } }), { virtual: true });
jest.mock("expo-status-bar", () => ({ StatusBar: () => null }), { virtual: true });
jest.mock("react-native-svg", () => {
  const Stub = () => null;
  return { __esModule: true, default: Stub, Circle: Stub, Defs: Stub, G: Stub, Path: Stub, Pattern: Stub, Rect: Stub, Text: Stub };
}, { virtual: true });

const { Alert, Linking } = jest.requireMock("react-native");
const EMAIL = "driver@example.invalid";
const SIGNUP = "https://apply.example.invalid/driver";

function mount(options: { methods?: string[]; signup?: string | null; locale?: string } = {}) {
  const saved = new Map<string, string>(options.locale ? [["mobile.v2.locale", options.locale]] : []);
  const auth = {
    signInWithPassword: jest.fn(async () => ({ error: null as unknown })),
    signInWithOtp: jest.fn(async () => ({ error: null as unknown })),
    verifyOtp: jest.fn(async () => ({ error: null as unknown })),
  };
  const onLocaleChange = jest.fn();
  render(
    <SignInScreen
      appName="FieldOps"
      client={{ auth } as unknown as React.ComponentProps<typeof SignInScreen>["client"]}
      methods={options.methods ?? ["password", "magic_link"]}
      driverSignupUrl={options.signup === undefined ? SIGNUP : options.signup}
      storage={{
        getItem: async (key: string) => saved.get(key) ?? null,
        setItem: async (key: string, value: string) => { saved.set(key, value); },
        removeItem: async (key: string) => { saved.delete(key); },
      }}
      displayPolicy={normalizeMobileDisplayPolicy(null)}
      onLocaleChange={onLocaleChange}
    />,
  );
  return { auth, saved, onLocaleChange };
}

const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const submit = () => screen.getByTestId("mobile-signin-submit");

beforeEach(() => jest.clearAllMocks());

test("password sign-in waits for both fields, then sends the trimmed address once", async () => {
  const { auth } = mount();
  await screen.findByText(EN_STRINGS.login.welcome);
  expect(submit()).toHaveAttribute("aria-disabled", "true");
  type("Email", ` ${EMAIL.toUpperCase()} `);
  type("Password", "synthetic");
  fireEvent.click(submit());
  fireEvent.click(submit());
  await waitFor(() => expect(submit()).not.toHaveAttribute("aria-disabled", "true"));
  expect(auth.signInWithPassword).toHaveBeenCalledTimes(1);
  expect(auth.signInWithPassword).toHaveBeenCalledWith({ email: EMAIL, password: "synthetic" });
});

test("a refused or failed sign-in is announced and leaves the form usable", async () => {
  const { auth } = mount({ methods: ["password"] });
  auth.signInWithPassword
    .mockResolvedValueOnce({ error: new Error("Invalid login credentials") })
    .mockRejectedValueOnce(new Error("Failed to fetch"));
  type("Email", EMAIL);
  type("Password", "synthetic");
  fireEvent.click(submit());
  expect(await screen.findByRole("alert")).toHaveAttribute("aria-live", "assertive");
  expect(Alert.alert).toHaveBeenCalledWith(EN_STRINGS.auth.signInFailed, expect.any(String));
  await waitFor(() => expect(submit()).not.toHaveAttribute("aria-disabled", "true"));
  fireEvent.click(submit());
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(EN_STRINGS.auth.networkUnreachable));
});

test("email code: send, resend, then verify, with Arabic digits accepted", async () => {
  const { auth } = mount({ methods: ["magic_link"] });
  expect(screen.queryByTestId("mobile-signin-method-password")).toBeNull();
  type("Email", EMAIL);
  fireEvent.click(submit());
  await screen.findByText(EN_STRINGS.auth.codeSent.replace("{email}", EMAIL));
  await waitFor(() => expect(submit()).toHaveTextContent(EN_STRINGS.auth.verifyCode));
  fireEvent.click(screen.getByTestId("fieldops-signin-resend"));
  await waitFor(() => expect(auth.signInWithOtp).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(submit()).toHaveTextContent(EN_STRINGS.auth.verifyCode));
  type("Verification code", "١٢٣٤٥٦");
  fireEvent.click(submit());
  await waitFor(() => expect(auth.verifyOtp).toHaveBeenCalledWith({ email: EMAIL, token: "123456", type: "email" }));
});

test("an unknown address is never registered and gets the same next step as a known one", async () => {
  const { auth } = mount({ methods: ["magic_link"] });
  auth.signInWithOtp.mockResolvedValueOnce({ error: { code: "otp_disabled", status: 422 } });
  type("Email", EMAIL);
  fireEvent.click(submit());
  await screen.findByText(EN_STRINGS.auth.codeSent.replace("{email}", EMAIL));
  expect(auth.signInWithOtp).toHaveBeenCalledWith({ email: EMAIL, options: { shouldCreateUser: false } });
  expect(Alert.alert).not.toHaveBeenCalled();
});

test("a changed address asks for a new code", async () => {
  const { auth } = mount({ methods: ["magic_link"] });
  type("Email", EMAIL);
  fireEvent.click(submit());
  await screen.findByLabelText("Verification code");
  type("Email", "other@example.invalid");
  expect(screen.queryByLabelText("Verification code")).toBeNull();
  await waitFor(() => expect(submit()).toHaveTextContent(EN_STRINGS.auth.sendCode));
  expect(auth.verifyOtp).not.toHaveBeenCalled();
});

test("the language switch changes the screen and saves the shell's language", async () => {
  const { saved, onLocaleChange } = mount();
  await screen.findByText(EN_STRINGS.login.welcome);
  fireEvent.click(screen.getByTestId("fieldops-signin-language"));
  await screen.findByText(AR_STRINGS.login.welcome);
  expect(screen.getByTestId("mobile-signin-screen").closest("[lang]")).toHaveAttribute("dir", "rtl");
  expect(screen.getByLabelText(AR_STRINGS.auth.passwordPlaceholder)).toBeInTheDocument();
  expect(onLocaleChange).toHaveBeenCalledWith("ar-SA");
  await waitFor(() => expect(saved.get("mobile.v2.locale")).toBe("ar-SA"));
  fireEvent.click(screen.getByTestId("fieldops-signin-language"));
  await screen.findByText(EN_STRINGS.login.welcome);
  expect(onLocaleChange).toHaveBeenLastCalledWith("en-SA");
});

test("driver sign-up opens the configured page, and is left out when there is none", async () => {
  mount();
  await act(async () => { fireEvent.click(screen.getByTestId("fieldops-driver-signup")); });
  expect(Linking.openURL).toHaveBeenCalledWith(SIGNUP);
});

test("with no sign-up page the screen says so and shows no dead link", async () => {
  mount({ signup: null, locale: "ar-SA" });
  await screen.findByText(AR_STRINGS.auth.signupUnavailable);
  expect(screen.queryByTestId("fieldops-driver-signup")).toBeNull();
});
