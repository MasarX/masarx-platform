// #427 and #440: the shared sign-in (Portal, and the Next.js console until cut-over) explains an invalid email
// and a disabled Sign in, and draws its method radios as an outline ring and a filled dot.
import * as fs from "fs";
import * as path from "path";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { unwrapMessagesImport } from "@masarx/config";
import * as enRaw from "../../packages/config/messages/en.json";
import * as arRaw from "../../packages/config/messages/ar.json";
import { AuthSignIn } from "../../packages/ui/src/auth-sign-in";
import { radioClasses, switchThumbClasses } from "../../packages/ui/src/form-classes";
import { renderWithIntl } from "./test-utils";

const signInWithPassword = jest.fn().mockResolvedValue({ error: null });
const signInWithOtp = jest.fn().mockResolvedValue({ error: null });
const searchParams = new URLSearchParams();
const router = { replace: jest.fn(), refresh: jest.fn() };

jest.mock("next/navigation", () => ({
  usePathname: () => "/portal",
  useSearchParams: () => searchParams,
  useRouter: () => router,
}));

jest.mock("@masarx/auth/browser", () => ({
  createBrowserClient: () => ({ auth: { signInWithPassword, signInWithOtp } }),
}));

type Messages = Record<string, unknown>;
const messages = {
  en: unwrapMessagesImport(enRaw as Messages | { default: Messages }) as Messages,
  ar: unwrapMessagesImport(arRaw as Messages | { default: Messages }) as Messages,
};
const copyFor = (locale: "en" | "ar") => {
  const signIn = ((messages[locale].ui as Messages).auth as Messages).signIn as {
    emailLabel: string;
    passwordLabel: string;
    submit: string;
    errors: { email: string; passwordRequired: string; signInFailed: string };
    failure?: Record<"invalidCredentials" | "rateLimited" | "network", string>;
    submitReason?: { email?: string; password?: string };
  };
  return signIn;
};

function renderSignIn(locale: "en" | "ar", methods: string[]) {
  return renderWithIntl(<AuthSignIn appLabel="Portal" methods={methods} />, { locale, messages: messages[locale] });
}

function describedText(element: HTMLElement) {
  const ids = (element.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean);
  return ids.map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
}

beforeEach(() => {
  signInWithPassword.mockClear();
  signInWithOtp.mockClear();
});

describe.each(["en", "ar"] as const)("shared sign-in validation (%s)", (locale) => {
  const copy = copyFor(locale);

  test("an invalid email is marked and explained when the field is left", async () => {
    const user = userEvent.setup();
    renderSignIn(locale, ["magic_link"]);
    const email = screen.getByLabelText(copy.emailLabel);

    await user.type(email, "not-an-email");
    await user.tab();

    expect(email).toHaveAttribute("aria-invalid", "true");
    expect(email).toHaveClass(
      "border-[rgb(var(--ui-danger))]",
      "ring-1",
      "ring-[rgb(var(--ui-danger)/0.2)]"
    );
    expect(screen.getByRole("alert")).toHaveTextContent(copy.errors.email);
    expect(describedText(email)).toBe(copy.errors.email);
    // The translated message replaces the browser's own bubble.
    expect(email.closest("form")).toHaveAttribute("novalidate");

    await user.click(screen.getByRole("button", { name: copy.submit }));
    expect(signInWithOtp).not.toHaveBeenCalled();

    await user.clear(email);
    await user.type(email, "ops@example.com");
    expect(email).toHaveAttribute("aria-invalid", "false");
    expect(email).not.toHaveClass("border-[rgb(var(--ui-danger))]");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  test("an invalid password input applies the danger border alongside aria-invalid", async () => {
    const user = userEvent.setup();
    renderSignIn(locale, ["password"]);
    await user.type(screen.getByLabelText(copy.emailLabel), "ops@example.com");
    const password = screen.getByLabelText(copy.passwordLabel);

    await user.click(password);
    await user.tab();

    expect(password).toHaveAttribute("aria-invalid", "true");
    expect(password).toHaveClass(
      "border-[rgb(var(--ui-danger))]",
      "ring-1",
      "ring-[rgb(var(--ui-danger)/0.2)]"
    );
    expect(screen.getByRole("alert")).toHaveTextContent(copy.errors.passwordRequired);

    await user.type(password, "synthetic-password");
    expect(password).toHaveAttribute("aria-invalid", "false");
    expect(password).not.toHaveClass("border-[rgb(var(--ui-danger))]");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  test("a disabled Sign in names the field it waits for", async () => {
    const user = userEvent.setup();
    renderSignIn(locale, ["password"]);
    const submit = screen.getByRole("button", { name: copy.submit });

    expect(copy.submitReason?.email).toEqual(expect.any(String));
    expect(copy.submitReason?.password).toEqual(expect.any(String));
    expect(submit).toBeDisabled();
    expect(submit).toHaveClass("disabled:cursor-not-allowed", "disabled:opacity-50");
    expect(describedText(submit)).toBe(copy.submitReason?.email);
    expect(screen.getByText(copy.submitReason!.email!)).toBeVisible();

    await user.type(screen.getByLabelText(copy.emailLabel), "ops@example.com");
    expect(submit).toBeDisabled();
    expect(describedText(submit)).toBe(copy.submitReason?.password);

    await user.type(screen.getByLabelText(copy.passwordLabel), "synthetic-password");
    expect(submit).toBeEnabled();
    expect(submit).not.toHaveAttribute("aria-describedby");
  });

  test("method radios are drawn, not the native disc", () => {
    renderSignIn(locale, ["magic_link", "password"]);
    const radios = screen.getAllByRole("radio");
    expect(radios).toHaveLength(2);
    for (const radio of radios) {
      expect(radio.className.split(/\s+/)).toEqual(
        expect.arrayContaining(["appearance-none", "rounded-full", "forced-colors:appearance-auto"])
      );
      // The input itself must meet the 24px minimum even inside the larger label.
      expect(radio.className.split(/\s+/)).toEqual(expect.arrayContaining(["size-6", "shrink-0"]));
      expect(radio.closest("label")?.className.split(/\s+/)).toContain("min-h-[44px]");
    }
  });

  // #427: only a wrong email or password asks the user to check them; the server's text never shows.
  test.each([
    ["password", "invalidCredentials", { code: "invalid_credentials", status: 400, message: "Raw backend detail" }],
    ["password", "rateLimited", { code: "over_request_rate_limit", status: 429, message: "Raw backend detail" }],
    ["magic_link", "rateLimited", { code: "over_email_send_rate_limit", status: 429, message: "Raw backend detail" }],
    ["password", "network", { name: "AuthRetryableFetchError", status: 0, message: "Raw backend detail" }],
    ["password", "signInFailed", { code: "unexpected_failure", status: 500, message: "Raw backend detail" }],
  ] as const)("a %s failure shows the %s message", async (method, key, error) => {
    (method === "password" ? signInWithPassword : signInWithOtp).mockResolvedValueOnce({ error });
    const user = userEvent.setup();
    renderSignIn(locale, [method]);
    await user.type(screen.getByLabelText(copy.emailLabel), "ops@example.com");
    if (method === "password") await user.type(screen.getByLabelText(copy.passwordLabel), "synthetic-password");
    await user.click(screen.getByRole("button", { name: copy.submit }));

    const text = key === "signInFailed" ? copy.errors.signInFailed : copy.failure?.[key];
    expect(typeof text).toBe("string");
    expect(await screen.findByText(text!, { exact: false })).toBeInTheDocument();
    expect(screen.queryByText(/Raw backend/)).toBeNull();
    // New copy is hand-written Arabic, not the English text.
    if (locale === "ar" && key !== "signInFailed") expect(text).not.toBe(copyFor("en").failure?.[key]);
  });
});

// #440: forced colors (Windows High Contrast) replace drawn fills with system colours and drop shadows.
describe("drawn controls in forced colors (#440)", () => {
  test("the radio returns to the native control, so the system draws its checked state", () => {
    expect(radioClasses.split(/\s+/)).toContain("forced-colors:appearance-auto");
  });

  test("the switch thumb keeps a system-colour outline, so its position shows the state", () => {
    expect(switchThumbClasses.split(/\s+/)).toContain("forced-colors:border");
  });
});

// #440: pure check, like the shared focus ring (#913): the radio's ring and dot colours come from radioClasses
// and their token values from tokens.css, and each clears 3:1 (WCAG 2.2 1.4.11) on paper and surface.
describe("radio outline and dot contrast (#440)", () => {
  const css = fs.readFileSync(path.join(__dirname, "..", "..", "packages/ui/src/tokens.css"), "utf8");
  const classes = radioClasses.split(/\s+/).filter(Boolean);
  const tokenOf = (pattern: RegExp) => {
    const match = classes.map((c) => c.match(pattern)).find((m): m is RegExpMatchArray => m !== null);
    if (!match) throw new Error(`radioClasses has no class matching ${pattern}`);
    return `--${match[1]}`;
  };

  test("the native control is replaced", () => {
    expect(classes).toContain("appearance-none");
    expect(classes.some((c) => c.startsWith("accent-"))).toBe(false);
  });

  test.each([
    ["light", [":root"]],
    ["dark", [":root", ':root[data-theme="dark"]']],
  ])("ring and dot reach 3:1 in %s", (_theme, selectors) => {
    const vars = new Map<string, number[]>();
    for (const selector of selectors) {
      const start = css.indexOf(`${selector} {`);
      expect(start).toBeGreaterThanOrEqual(0);
      const body = css.slice(start, css.indexOf("}", start));
      for (const m of body.matchAll(/(--ui-[\w-]+):\s*(\d+) (\d+) (\d+);/g)) vars.set(String(m[1]), [+m[2]!, +m[3]!, +m[4]!]);
    }
    const token = (name: string): number[] => {
      const rgb = vars.get(name);
      if (!rgb) throw new Error(`unknown token: ${name}`);
      return rgb;
    };
    const lin = (v: number) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    const lum = (rgb: number[]) => 0.2126 * lin(rgb[0]!) + 0.7152 * lin(rgb[1]!) + 0.0722 * lin(rgb[2]!);
    const contrast = (a: number[], b: number[]) => {
      const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x) as [number, number];
      return (hi + 0.05) / (lo + 0.05);
    };

    const ring = token(tokenOf(/^border-(ui-[\w-]+)$/));
    const dot = token(tokenOf(/^checked:before:bg-(ui-[\w-]+)$/));
    for (const bg of [token("--ui-paper"), token("--ui-surface")]) {
      expect(contrast(ring, bg)).toBeGreaterThanOrEqual(3);
      expect(contrast(dot, bg)).toBeGreaterThanOrEqual(3);
    }
  });
});
