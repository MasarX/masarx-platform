// #2213: axe scrollable-region-focusable also flags boxes that scroll only sideways, and the access policy request
// page's current-policy JSON must be a named, focusable region (QA hardening on #2216), in English and Arabic.
import * as fs from "fs";
import * as path from "path";
import type React from "react";
import { render, screen, within } from "@testing-library/react";
import { createUiServerClient } from "@masarx/api/server";
import { AccessPolicyRequestPage } from "../../packages/ui/src/access-policy-request-page";
import { focusRingClasses } from "../../packages/ui/src/form-classes";
import { createUiTranslator } from "../../packages/ui/src/i18n";

let mockLocale = "en";
jest.mock("server-only", () => ({}));
jest.mock("@masarx/config", () => ({
  ...jest.requireActual("@masarx/config"),
  getPublicConfig: () => ({ locale: mockLocale }),
}));
jest.mock("next/navigation", () => ({
  usePathname: () => "/access-policy/request",
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ children, href, ...props }: React.PropsWithChildren<{ href: string }>) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));
jest.mock("../../packages/ui/src/access-policy-request-form", () => ({
  AccessPolicyRequestForm: () => <div data-testid="access-policy-request-mock-form" />,
}));
jest.mock("@masarx/api/server", () => ({
  createUiServerClient: jest.fn(),
}));

const scopeId = "550e8400-e29b-41d4-a716-446655440000";
const policy = {
  policy: {
    capabilities: Array.from({ length: 40 }, (_, index) => ({ key: `capability_${index}.read`, label: `Capability ${index}` })),
    roles: [{ key: "ops_admin", label: "Ops admin", capability_keys: ["*"] }],
    assignments: {},
  },
  settings_resolution_id: "660e8400-e29b-41d4-a716-446655440222",
  scope_type: "tenant",
  scope_id: scopeId,
  scope_label: "Sample Organization",
};

describe.each(["en", "ar"])("access policy request current policy region (%s)", (locale) => {
  beforeEach(() => {
    mockLocale = locale;
    jest.mocked(createUiServerClient).mockReturnValue({
      me: jest.fn().mockResolvedValue({
        access_scope: { scope_type: "tenant", scope_id: scopeId, scope_label: "Sample Organization" },
      }),
      accessPolicy: jest.fn().mockResolvedValue(policy),
      requestAccessPolicyChange: jest.fn(),
    } as never);
  });

  test("the current policy JSON scrolls as a named, focusable region", async () => {
    const t = createUiTranslator("ui.accessPolicyRequestPage", { locale });
    const page = await AccessPolicyRequestPage({
      appLabel: "Console",
      testIdPrefix: "console-access-policy-request",
      returnHref: "/access-policy",
    });
    render(page as React.ReactElement);

    const section = screen.getByTestId("console-access-policy-request-section-current");
    const region = within(section).getByRole("region", { name: t("summary.currentPolicy") });
    expect(region.tagName).toBe("PRE");
    expect(region.getAttribute("tabindex")).toBe("0");
    expect(region.className).toContain("max-h-80");
    expect(region.className).toContain("overflow-auto");
    const classes = Array.from(region.classList);
    for (const token of focusRingClasses.split(" ")) expect(classes).toContain(token);
    expect(region.textContent).toContain("capability_39.read");
    region.focus();
    expect(region).toHaveFocus();
  });
});

test("pickup record region names come from both catalogs", () => {
  for (const key of ["regions.failureAction", "regions.pickupRequest", "regions.pickupAssignment"]) {
    const en = createUiTranslator("ui.pickupOperations", { locale: "en" })(key);
    const ar = createUiTranslator("ui.pickupOperations", { locale: "ar" })(key);
    expect(en).not.toBe(key);
    expect(ar).not.toBe(key);
    expect(ar).not.toBe(en);
    expect(ar).toMatch(/[؀-ۿ]/);
  }
});

// A <pre> holds only text, and a plain data table holds no control, so either one that scrolls in any direction,
// sideways included, must be a named, focusable region. The shared scrollRegionProps helper supplies role, tabIndex,
// aria-label and the focus ring, so a scroll box written with a literal className and no region role is an offender.
test("no shared UI component scrolls a <pre> or a table, in any direction, without the scroll-region props", () => {
  const root = path.join(__dirname, "../../packages/ui/src");
  const offenders: string[] = [];
  const scrolls = (className: string) => className.split(/\s+/).some((name) => /^overflow(-[xy])?-auto$/.test(name));
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".tsx") && !entry.name.endsWith(".stories.tsx")) {
        const source = fs.readFileSync(full, "utf8");
        const file = path.relative(root, full);
        for (const match of source.matchAll(/<pre\b([^>]*?)className="([^"]*)"([^>]*)>/g)) {
          if (scrolls(match[2]) && !/role="region"/.test(match[1] + match[3])) offenders.push(`${file}: <pre ${match[2]}>`);
        }
        for (const match of source.matchAll(/<div\b([^>]*?)className="([^"]*)"([^>]*)>\s*<table\b/g)) {
          if (scrolls(match[2]) && !/role="region"/.test(match[1] + match[3])) offenders.push(`${file}: <div ${match[2]}><table>`);
        }
      }
    }
  };
  walk(root);
  expect(offenders).toEqual([]);
});
