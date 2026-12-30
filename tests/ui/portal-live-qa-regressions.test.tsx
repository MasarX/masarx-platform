jest.mock("@masarx/ui", () => ({
  SkipLink: jest.requireActual("../../packages/ui/src/skip-link").SkipLink,
}));

jest.mock("@masarx/api", () => ({
  ...jest.requireActual("@masarx/api"),
  createUiClient: jest.fn(),
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/resources/shipments",
}));

jest.mock("../../packages/ui/src/read-registry-client", () => ({
  useReadRegistry: () => ({ data: { resources: [], scopes: null }, isError: false }),
}));

import * as React from "react";
import { renderToString } from "react-dom/server";
import { hydrateRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createTranslator, NextIntlClientProvider } from "next-intl";
import { createUiClient } from "@masarx/api";
import { resolveTenantBranding } from "@masarx/config/tenant-branding";
import { resolvePortalAppName } from "../../apps/portal/app/_frame/app-name";
import { PortalFrame } from "../../apps/portal/app/_frame/portal-frame";
import {
  normalizeIntlSpaces,
  TimeZoneProvider,
  useFormat,
} from "../../apps/portal/app/_kit/format";
import { Workbench } from "../../apps/portal/app/_kit/workbench";
import { FileField } from "../../apps/portal/app/help/requests/_parts/files";
import { ShipmentDetail } from "../../apps/portal/app/resources/shipments/_parts/shipment-detail";
import { loadMessages } from "../../apps/portal/i18n";
import { ToastHost } from "../../packages/ui/src/use-toast";
import { renderPortal } from "./portal-test-utils";

const WINDOW_START = "2026-12-29T23:45:00Z"; // Wed, Dec 30, 2:45 AM in Asia/Riyadh
const WINDOW_END = "2026-12-30T03:45:00Z"; // Wed, Dec 30, 6:45 AM in Asia/Riyadh

function WindowProbe() {
  const format = useFormat();
  return (
    <div data-testid="window-probe">
      <span data-testid="window-value">{format.window(WINDOW_START, WINDOW_END)}</span>
      <span data-testid="datetime-value">{format.dateTime(WINDOW_START)}</span>
      <span data-testid="time-value">{format.time(WINDOW_START)}</span>
    </div>
  );
}

describe("P1-1: Portal delivery window formatting and SSR hydration parity", () => {
  it("normalizes thin and narrow no-break spaces while preserving regular spaces and RTL characters", () => {
    expect(normalizeIntlSpaces("Wed, Dec 30, 2:45\u2009–\u20096:45\u202fAM")).toBe(
      "Wed, Dec 30, 2:45 – 6:45 AM",
    );
    expect(normalizeIntlSpaces("الأربعاء، 30 ديسمبر، 2:45\u2009–\u20096:45\u202fص")).toBe(
      "الأربعاء، 30 ديسمبر، 2:45 – 6:45 ص",
    );
  });

  it.each(["en", "ar"] as const)(
    "emits no U+2009 or U+202F whitespace in %s and hydrates cleanly from SSR markup",
    async (locale) => {
      const messages = (await loadMessages(locale)) as Record<string, unknown>;
      const tree = (
        <NextIntlClientProvider locale={locale} messages={messages}>
          <TimeZoneProvider value="Asia/Riyadh">
            <WindowProbe />
          </TimeZoneProvider>
        </NextIntlClientProvider>
      );

      const ssrHtml = renderToString(tree);
      expect(ssrHtml).not.toMatch(/[\u2009\u202f]/);

      const container = document.createElement("div");
      container.innerHTML = ssrHtml;
      document.body.appendChild(container);
      const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
      let root: ReturnType<typeof hydrateRoot> | null = null;
      try {
        await act(async () => {
          root = hydrateRoot(container, tree);
        });
        expect(consoleError).not.toHaveBeenCalled();
        const windowText =
          container.querySelector('[data-testid="window-value"]')?.textContent ?? "";
        expect(windowText.length).toBeGreaterThan(0);
        expect(windowText).not.toMatch(/[\u2009\u202f]/);
        const dateTimeText =
          container.querySelector('[data-testid="datetime-value"]')?.textContent ?? "";
        const timeText =
          container.querySelector('[data-testid="time-value"]')?.textContent ?? "";
        expect(dateTimeText).not.toMatch(/[\u2009\u202f]/);
        expect(timeText).not.toMatch(/[\u2009\u202f]/);
      } finally {
        await act(async () => {
          root?.unmount();
        });
        container.remove();
        consoleError.mockRestore();
      }
    },
  );
});

describe("P2-1: Portal header brand and title localize in Arabic RTL mode", () => {
  it("resolves Arabic default brand names to localized app.title while preserving EN and custom overrides", () => {
    expect(
      resolvePortalAppName({
        locale: "ar",
        configuredName: "Portal",
        localizedTitle: "بوابة MasarX",
      }),
    ).toBe("بوابة MasarX");
    expect(
      resolvePortalAppName({
        locale: "ar-SA",
        configuredName: "MasarX Portal",
        localizedTitle: "بوابة MasarX",
      }),
    ).toBe("بوابة MasarX");
    expect(
      resolvePortalAppName({
        locale: "en",
        configuredName: "Portal",
        localizedTitle: "MasarX Portal",
      }),
    ).toBe("Portal");
    expect(
      resolvePortalAppName({
        locale: "ar",
        configuredName: "Najd Express",
        localizedTitle: "بوابة MasarX",
      }),
    ).toBe("Najd Express");
  });

  it("renders localized Arabic brand in both signed-out and signed-in PortalFrame instead of raw English Portal", async () => {
    const arMessages = (await loadMessages("ar")) as Record<string, unknown>;
    const t = createTranslator({ locale: "ar", messages: arMessages as never });
    const baseContext = {
      appKey: "portal" as const,
      appBasePath: "",
      appName: "Portal",
      config: {
        appName: "Portal",
        supabaseUrl: "http://127.0.0.1:55421",
        supabaseAnonKey: "synthetic-key",
        authMethods: ["password"],
        locale: "ar",
      },
      configError: null,
      locale: "ar",
      isRtl: true,
      messages: arMessages,
      t,
      me: {
        user: { id: "user-1", email: "sender@example.test" },
        org: { id: "org-1", name: "Najd Delivery" },
        access_scope: { scope_type: "sender", scope_id: "sender-1", scope_label: "Najd Store" },
        capabilities: ["shipments.read"],
      },
      navigation: {
        sections: [
          {
            id: "home",
            label: "الرئيسية",
            items: [{ id: "portal-home", label: "الرئيسية", href: "/" }],
          },
        ],
      },
      contextError: null,
      hasSession: false,
      accessToken: null,
      sessionUserId: null,
      safeBasePath: "",
      scopeRequestHref: null,
      scopeRequestId: null,
      signOutHref: null,
      signOutRequestId: null,
      uiDefaults: {} as never,
      landingHref: "/",
    };

    const { unmount } = render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <NextIntlClientProvider locale="ar" messages={arMessages}>
          <ToastHost>
            <PortalFrame context={baseContext as never}>
              <div>content</div>
            </PortalFrame>
          </ToastHost>
        </NextIntlClientProvider>
      </QueryClientProvider>,
    );
    const signedOutHeader = screen.getByRole("banner");
    expect(signedOutHeader).toHaveTextContent("بوابة MasarX");
    expect(signedOutHeader).not.toHaveTextContent(/\bPortal\b/);
    unmount();

    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <NextIntlClientProvider locale="ar" messages={arMessages}>
          <ToastHost>
            <PortalFrame context={{ ...baseContext, hasSession: true } as never}>
              <div>content</div>
            </PortalFrame>
          </ToastHost>
        </NextIntlClientProvider>
      </QueryClientProvider>,
    );
    const signedInHeader = screen.getByTestId("portal-app-shell-toolbar");
    expect(signedInHeader).toHaveTextContent("بوابة MasarX");
    expect(signedInHeader).not.toHaveTextContent(/\bPortal\b/);
  });
});

describe("P2-1b: Portal tenant branding stays scoped across org switches and RTL", () => {
  it("renders each organization mark and validated tokens after an Arabic org switch", async () => {
    const messages = (await loadMessages("ar")) as Record<string, unknown>;
    const t = createTranslator({ locale: "ar", messages: messages as never });
    const brandingA = resolveTenantBranding({
      organizationId: "org-a",
      name: "A Logistics",
      logoUrl: "https://cdn.example.test/a.svg",
      primaryColor: "#123456",
      accentColor: "#0f766e",
      locale: "en",
    });
    const brandingB = resolveTenantBranding({
      organizationId: "org-b",
      name: "شركة باء",
      logoUrl: "https://cdn.example.test/b.svg",
      primaryColor: "#1d4ed8",
      accentColor: "#ffffff",
      locale: "ar",
    });
    const context = (branding: ReturnType<typeof resolveTenantBranding>) => ({
      appKey: "portal" as const,
      appBasePath: "",
      appName: "Portal",
      config: {
        appName: "Portal",
        supabaseUrl: "http://127.0.0.1:55421",
        supabaseAnonKey: "synthetic-key",
        authMethods: ["password"],
        locale: "ar",
      },
      configError: null,
      locale: "ar",
      isRtl: true,
      messages,
      t,
      me: {
        user: { id: "user-1", email: "sender@example.test" },
        org: { id: branding.organizationId, name: branding.orgName },
        access_scope: { scope_type: "sender", scope_id: "sender-1", scope_label: "متجر باء" },
        capabilities: ["shipments.read"],
      },
      navigation: { sections: [{ id: "home", label: "الرئيسية", items: [{ id: "portal-home", label: "الرئيسية", href: "/" }] }] },
      contextError: null,
      hasSession: true,
      accessToken: null,
      sessionUserId: "user-1",
      safeBasePath: "",
      scopeRequestHref: null,
      scopeRequestId: null,
      signOutHref: null,
      signOutRequestId: null,
      uiDefaults: {} as never,
      landingHref: "/",
      tenantBranding: branding,
    });

    const view = render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <NextIntlClientProvider locale="ar" messages={messages}>
          <ToastHost><PortalFrame context={context(brandingA) as never}><div>content</div></PortalFrame></ToastHost>
        </NextIntlClientProvider>
      </QueryClientProvider>,
    );
    const firstShell = screen.getByTestId("portal-app-shell-toolbar").parentElement!;
    expect(firstShell).toHaveAttribute("data-tenant-branding", "org-a");
    expect(firstShell).toHaveStyle({ "--action": brandingA.primaryColor });
    expect(firstShell.querySelector(`img[src="${brandingA.logoUrl}"]`)).toBeInTheDocument();

    view.rerender(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <NextIntlClientProvider locale="ar" messages={messages}>
          <ToastHost><PortalFrame context={context(brandingB) as never}><div>content</div></PortalFrame></ToastHost>
        </NextIntlClientProvider>
      </QueryClientProvider>,
    );
    const switchedShell = screen.getByTestId("portal-app-shell-toolbar").parentElement!;
    expect(switchedShell).toHaveAttribute("data-tenant-branding", "org-b");
    expect(switchedShell).toHaveStyle({ "--action": brandingB.primaryColor });
    expect(switchedShell.querySelector(`img[src="${brandingB.logoUrl}"]`)).toBeInTheDocument();
    expect(switchedShell).toHaveTextContent("شركة باء");
  });
});

describe("P2-2: WCAG 2.2 AA 2.5.8 target size wrappers and classes in Portal Workbench and ShipmentDetail", () => {
  beforeEach(() => {
    jest.mocked(createUiClient).mockReturnValue({
      savedViews: jest.fn().mockResolvedValue({ views: [], default_view_id: null, can_share: false }),
      listResource: jest.fn().mockResolvedValue({ items: [], total: 0 }),
    } as never);
  });

  it("wraps table selection checkboxes in >=24px labels, ensures sortable headers have min-w-[24px] min-h-[24px], and sizes row links", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await renderPortal(
      <QueryClientProvider client={queryClient}>
        <Workbench
          id="shipments-target-size"
          label="Shipments"
          source={{
            rows: [
              { id: "s1", tracking_number: "MX-100", due: "Dec 30" },
              { id: "s2", tracking_number: "MX-101", due: "Dec 31" },
            ],
          }}
          columns={[
            { key: "tracking_number", label: "Tracking #" },
            { key: "due", label: "Due", sortable: true },
          ]}
          rowId={(row) => String(row.id)}
          title={(row) => String(row.tracking_number)}
          href={(row) => `/resources/shipments?id=${String(row.id)}`}
          bulk={[]}
        />
      </QueryClientProvider>,
    );

    const selectAll = screen.getByRole("checkbox", { name: "Select all rows" });
    const selectAllLabel = selectAll.closest("label");
    expect(selectAllLabel).not.toBeNull();
    expect(selectAllLabel).toHaveClass("inline-flex", "min-h-[32px]", "min-w-[32px]");

    const rowCheckbox = screen.getByRole("checkbox", { name: "Select MX-100" });
    const rowLabel = rowCheckbox.closest("label");
    expect(rowLabel).not.toBeNull();
    expect(rowLabel).toHaveClass("inline-flex", "min-h-[32px]", "min-w-[32px]");

    fireEvent.click(rowLabel!);
    expect(rowCheckbox).toBeChecked();

    const dueButton = screen.getByRole("button", { name: "Due" });
    expect(dueButton).toHaveClass("inline-flex", "min-h-[24px]", "min-w-[24px]");

    const rowLink = screen.getByRole("link", { name: "MX-100" });
    expect(rowLink).toHaveClass("inline-flex", "min-h-[28px]", "min-w-[24px]");
  });

  it("gives the recipient phone tel: link in ShipmentDetail a >=24px target height on desktop and >=44px on mobile", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await renderPortal(
      <QueryClientProvider client={queryClient}>
        <TimeZoneProvider value="Asia/Riyadh">
          <ShipmentDetail
            id="ship-1"
            core={{
              state: "ready",
              partial: false,
              shipment: {
                id: "ship-1",
                status: "delivered",
                tracking_number: "TRK-1",
                promised_window_start_at: WINDOW_START,
                promised_window_end_at: WINDOW_END,
              },
              names: { recipient: "Noura", sender: "Najd Store", client: "" },
              recipient: { phone_number: "+966500000001" },
              to: null,
              from: null,
              changes: null,
              staffChanges: [],
              trackingBase: null,
              fieldLabels: {},
            }}
            latest={null}
            label={null}
            history={null}
            proof={null}
            contents={null}
          />
        </TimeZoneProvider>
      </QueryClientProvider>,
    );

    const phoneLink = screen.getByRole("link", { name: "+966500000001" });
    expect(phoneLink).toHaveAttribute("href", "tel:+966500000001");
    expect(phoneLink).toHaveClass("inline-flex", "min-h-[44px]", "min-w-[24px]", "md:min-h-[24px]");
    expect(phoneLink).not.toHaveClass("md:min-h-0");
  });
});

describe("P2-3: Localized custom FileField on Support Request forms (EN & AR)", () => {
  function Harness({ locale }: { locale: "en" | "ar" }) {
    const [file, setFile] = React.useState<File | null>(null);
    return (
      <div>
        <FileField id={`support-file-${locale}`} file={file} onPick={setFile} />
        <button type="button" onClick={() => setFile(null)}>
          external-reset
        </button>
      </div>
    );
  }

  it.each([
    {
      locale: "en" as const,
      label: /^Attach a file/,
      choose: "Choose file",
      empty: "No file chosen",
      remove: "Remove file",
      typeError: "Only JPG, PNG and PDF files can be attached.",
      sizeError: "This file is empty or larger than 10 MB. Choose another one.",
    },
    {
      locale: "ar" as const,
      label: /^إرفاق ملف/,
      choose: "اختر ملفًا",
      empty: "لم يتم اختيار ملف",
      remove: "إزالة الملف",
      typeError: "يمكن إرفاق ملفات JPG وPNG وPDF فقط.",
      sizeError: "هذا الملف فارغ أو أكبر من 10 ميجابايت. اختر ملفًا آخر.",
    },
  ])(
    "renders localized file picker in $locale with hidden native input, handles selection, refusal, remove, and reset",
    async ({ locale, label, choose, empty, remove, typeError, sizeError }) => {
      const user = userEvent.setup({ applyAccept: false });
      const view = await renderPortal(<Harness locale={locale} />, { locale });

      const input = screen.getByLabelText(label) as HTMLInputElement;
      expect(input.type).toBe("file");
      expect(input).toHaveClass("sr-only");

      const chooseButton = screen.getByRole("button", { name: choose });
      expect(chooseButton).toHaveClass("min-h-[44px]", "focus-visible:ring-2", "focus-visible:ring-ui-accent");
      expect(screen.getByText(empty)).toBeInTheDocument();
      if (locale === "ar") {
        expect(view.container.textContent).not.toMatch(/Choose [Ff]ile|No file chosen/);
      }

      // Disallowed MIME type is refused with localized alert.
      await user.upload(input, new File(["<html></html>"], "bad.html", { type: "text/html" }));
      expect(screen.getByRole("alert")).toHaveTextContent(typeError);
      expect(screen.getByText(empty)).toBeInTheDocument();

      // Empty file (0 bytes) is refused with localized size alert.
      await user.upload(input, new File([], "empty.png", { type: "image/png" }));
      expect(screen.getByRole("alert")).toHaveTextContent(sizeError);

      // Oversized file (> 10 MB) is also refused with localized size alert.
      const tooBig = new File(["x"], "huge.pdf", { type: "application/pdf" });
      Object.defineProperty(tooBig, "size", { value: 10 * 1024 * 1024 + 1 });
      await user.upload(input, tooBig);
      expect(screen.getByRole("alert")).toHaveTextContent(sizeError);

      // Valid PNG selects cleanly, displays filename in <bdi>, and shows localized Remove button.
      await user.upload(input, new File(["ok"], "damage-proof.png", { type: "image/png" }));
      expect(screen.queryByRole("alert")).toBeNull();
      const fileName = screen.getByText("damage-proof.png");
      expect(fileName.tagName).toBe("BDI");
      const removeButton = screen.getByRole("button", { name: remove });
      expect(removeButton).toHaveClass("min-h-[44px]", "focus-visible:ring-2", "focus-visible:ring-ui-accent");

      // Clicking Remove clears selection back to localized empty text.
      await user.click(removeButton);
      expect(screen.getByText(empty)).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: remove })).toBeNull();

      // Selecting again and resetting externally clears the input value cleanly.
      await user.upload(input, new File(["pdf"], "invoice.pdf", { type: "application/pdf" }));
      expect(screen.getByText("invoice.pdf")).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "external-reset" }));
      expect(screen.getByText(empty)).toBeInTheDocument();
      expect(input.value).toBe("");
    },
  );
});
