import { render, screen } from "@testing-library/react";
import { MobileV2SignupScreen } from "../../apps/fieldops/src/mobile-v2-signup-screen";
import { MOBILE_V2_THEMES } from "../../apps/fieldops/src/mobile-v2-themes";
import ar from "../../packages/config/messages/ar.json";
import en from "../../packages/config/messages/en.json";
import { AuthSignIn } from "../../packages/ui/src/auth-sign-in";
import { renderWithIntl } from "./test-utils";

jest.mock("next/navigation", () => ({
  usePathname: () => "/console",
  useSearchParams: () => null,
  useRouter: () => ({ replace: jest.fn(), refresh: jest.fn() }),
}));

jest.mock("@masarx/auth/browser", () => ({
  createBrowserClient: () => ({ auth: {} }),
}));

jest.mock("react-native", () => jest.requireActual("react-native-web"), { virtual: true });
jest.mock("react-native-svg", () => {
  const Stub = () => null;
  return { __esModule: true, default: Stub, Circle: Stub, Path: Stub, Rect: Stub };
}, { virtual: true });

test.each([
  ["en", en],
  ["ar", ar],
] as const)("Console sign-in shows a readable email example in %s", (locale, messages) => {
  renderWithIntl(<AuthSignIn appLabel="Console" methods={["password"]} />, { locale, messages });

  const email = screen.getByRole("textbox");
  expect(email).toHaveAttribute("placeholder", "account@example.com");
  expect(email).toHaveAccessibleName();
});

test.each([
  ["en-SA", "Work email"],
  ["ar-SA", "بريد العمل"],
])("FieldOps sign-up shows a readable email example in %s", (locale, label) => {
  const noop = () => undefined;
  const props = {
    theme: MOBILE_V2_THEMES.light,
    locale,
    step: "profile" as const,
    phone: "",
    otp: "",
    name: "",
    employeeId: "",
    selectedRoleIds: [],
    roleOptions: [],
    onPhoneChange: noop,
    onOtpChange: noop,
    onNameChange: noop,
    onEmailChange: noop,
    onEmployeeIdChange: noop,
    onToggleRole: noop,
    onBack: noop,
    onSubmit: noop,
  };
  render(<MobileV2SignupScreen {...props} />);

  const email = screen.getByRole("textbox", { name: /^(Work email|بريد العمل)$/ });
  expect(email).toHaveAttribute("placeholder", "account@example.com");
  expect(email).toHaveAccessibleName(label);
});
