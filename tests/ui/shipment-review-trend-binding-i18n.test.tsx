import * as React from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { unwrapMessagesImport } from "@masarx/config";
import * as arRaw from "../../packages/config/messages/ar.json";
import * as enRaw from "../../packages/config/messages/en.json";
import { TrendChart } from "../../packages/ui/src/charts/trend-chart";
import { CustomerShipmentChangeReviewForm } from "../../packages/ui/src/customer-shipment-change-review-form";
import { renderWithIntl } from "./test-utils";

let mockLocale = "en";
const rpcMock = jest.fn();

jest.mock("@masarx/config", () => ({ ...jest.requireActual("@masarx/config"), getPublicConfig: () => ({ locale: mockLocale }) }));

jest.mock("next/navigation", () => ({
  usePathname: () => "/commands",
  useRouter: () => ({ refresh: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

jest.mock("@masarx/api", () => ({
  ...jest.requireActual("@masarx/api"),
  createUiClient: () => ({ rpc: rpcMock }),
}));

jest.mock("@masarx/api/server", () => ({ createUiServerClient: jest.fn() }));

jest.mock("../../packages/ui/src/command-registry", () => ({ fetchCommandRegistry: jest.fn() }));

type Messages = Record<string, unknown>;
type Catalog = {
  ui: {
    customerShipmentChanges: Record<string, string>;
    charts: Record<string, string>;
    commandCatalog: { fields: Record<string, string> };
  };
};
const catalogs = {
  en: unwrapMessagesImport(enRaw as Messages | { default: Messages }) as Catalog,
  ar: unwrapMessagesImport(arRaw as Messages | { default: Messages }) as Catalog,
};
const locales = ["en", "ar"] as const;
type Locale = (typeof locales)[number];

function fill(template: string, values: Record<string, string>) {
  return Object.entries(values).reduce((text, [key, value]) => text.replace(`{${key}}`, value), template);
}

function renderForm(locale: Locale, props: Partial<React.ComponentProps<typeof CustomerShipmentChangeReviewForm>> = {}) {
  mockLocale = locale;
  return renderWithIntl(
    <CustomerShipmentChangeReviewForm supportCaseId="case-1" testIdPrefix="review" {...props} />,
    { locale, messages: catalogs[locale] as unknown as Messages },
  );
}

beforeEach(() => {
  rpcMock.mockReset();
  mockLocale = "en";
});

describe("Customer shipment change review form text", () => {
  test.each(locales)("labels, placeholder, actions and hint come from the catalog in %s", async (locale) => {
    const text = catalogs[locale].ui.customerShipmentChanges;
    renderForm(locale);

    await waitFor(() => expect(screen.getByTestId("review-approve")).toBeEnabled());
    expect(screen.getByText(text.reviewReason)).toBeInTheDocument();
    expect(screen.getByTestId("review-reason")).toHaveAttribute("placeholder", text.reviewReasonPlaceholder);
    expect(screen.getByTestId("review-approve")).toHaveTextContent(text.approveAndApply);
    expect(screen.getByTestId("review-reject")).toHaveTextContent(text.reject);
    expect(screen.getByText(text.approvalsHint)).toBeInTheDocument();
  });

  test.each(locales)("a blocked request shows the catalog message in %s", (locale) => {
    renderForm(locale, { disabled: true });
    expect(screen.getByTestId("review-blocked")).toHaveTextContent(catalogs[locale].ui.customerShipmentChanges.reviewBlocked);
  });

  test.each(locales)("shows the catalog applying label while the review is pending in %s", async (locale) => {
    rpcMock.mockReturnValue(new Promise(() => undefined));
    renderForm(locale);
    await waitFor(() => expect(screen.getByTestId("review-approve")).toBeEnabled());
    await userEvent.setup().click(screen.getByTestId("review-approve"));
    expect(await screen.findByTestId("review-approve")).toHaveTextContent(catalogs[locale].ui.customerShipmentChanges.applying);
  });

  test.each(locales)("builds the approved readback message from the catalog in %s", async (locale) => {
    const text = catalogs[locale].ui.customerShipmentChanges;
    rpcMock.mockResolvedValue({
      ok: true,
      outcome: "applied",
      support_case_id: "case-1",
      current_snapshot: { tracking_number: "MX-1", shipment_status: "created", promised_delivery_date: "2026-12-03" },
    });
    renderForm(locale);
    await waitFor(() => expect(screen.getByTestId("review-approve")).toBeEnabled());
    await userEvent.setup().click(screen.getByTestId("review-approve"));

    const facts = [
      fill(text.readbackTracking, { value: "MX-1" }),
      fill(text.readbackStatus, { value: "created" }),
      fill(text.readbackDelivery, { value: "2026-12-03" }),
      fill(text.readbackCase, { value: "case-1" }),
    ].join("; ");
    expect(await screen.findByTestId("review-success")).toHaveTextContent(
      fill(text.readbackMessage, { message: text.outcomeApplied, facts }),
    );
    expect(screen.getByTestId("review-blocked")).toHaveTextContent(text.alreadyResolved);
  });

  test.each(locales)("shows the catalog rejection message without readback facts in %s", async (locale) => {
    const text = catalogs[locale].ui.customerShipmentChanges;
    rpcMock.mockResolvedValue({ ok: true, outcome: "rejected", support_case_id: "case-1", current_snapshot: { id: "s-1" } });
    renderForm(locale);
    await waitFor(() => expect(screen.getByTestId("review-reject")).toBeEnabled());
    await userEvent.setup().click(screen.getByTestId("review-reject"));
    expect(await screen.findByTestId("review-success")).toHaveTextContent(
      fill(text.readbackMessage, { message: text.outcomeRejected, facts: fill(text.readbackCase, { value: "case-1" }) }),
    );
  });

  test.each(locales)("a mismatched readback shows the catalog error in %s", async (locale) => {
    rpcMock.mockResolvedValue(null);
    renderForm(locale);
    await waitFor(() => expect(screen.getByTestId("review-approve")).toBeEnabled());
    await userEvent.setup().click(screen.getByTestId("review-approve"));
    expect(await screen.findByTestId("review-error")).toHaveTextContent(catalogs[locale].ui.customerShipmentChanges.readbackMismatch);
  });

  test.each(locales)("a failed request shows the catalog error in %s", async (locale) => {
    rpcMock.mockRejectedValue(new Error("synthetic transport failure"));
    renderForm(locale);
    await waitFor(() => expect(screen.getByTestId("review-approve")).toBeEnabled());
    await userEvent.setup().click(screen.getByTestId("review-approve"));
    const error = await screen.findByTestId("review-error");
    expect(error).toHaveTextContent(catalogs[locale].ui.customerShipmentChanges.reviewFailed);
    expect(error).not.toHaveTextContent("synthetic transport failure");
  });

  test.each(locales)("a submit without a decision shows the catalog error in %s", async (locale) => {
    renderForm(locale);
    await waitFor(() => expect(screen.getByTestId("review-approve")).toBeEnabled());
    fireEvent.submit(screen.getByTestId("review-form"));
    expect(await screen.findByTestId("review-error")).toHaveTextContent(
      catalogs[locale].ui.customerShipmentChanges.chooseValidDecision,
    );
    expect(rpcMock).not.toHaveBeenCalled();
  });
});

describe("Trend chart text", () => {
  test.each(locales)("names the untitled value table from the catalog in %s", (locale) => {
    mockLocale = locale;
    const { container } = renderWithIntl(
      <TrendChart data={[{ day: "2026-12-01", count: 3 }]} xKey="day" lines={[{ key: "count" }]} />,
      { locale, messages: catalogs[locale] as unknown as Messages },
    );
    expect(container.querySelector("caption")).toHaveTextContent(catalogs[locale].ui.charts.trendValues);
  });

  test.each(locales)("shows the catalog empty state in %s", (locale) => {
    mockLocale = locale;
    renderWithIntl(<TrendChart data={[]} xKey="day" lines={[{ key: "count" }]} />, {
      locale,
      messages: catalogs[locale] as unknown as Messages,
    });
    expect(screen.getByText(catalogs[locale].ui.charts.noDataAvailable)).toBeInTheDocument();
  });
});

describe("Command catalog text", () => {
  test.each(locales)("labels the binding stage from the catalog in %s", async (locale) => {
    mockLocale = locale;
    // The page's translator resolves the locale at import, so each locale loads a fresh module graph.
    const modules = {} as {
      React: typeof import("react");
      server: typeof import("react-dom/server");
      intl: typeof import("next-intl");
      api: typeof import("@masarx/api/server");
      registry: { fetchCommandRegistry: jest.Mock };
      page: typeof import("../../packages/ui/src/command-catalog-page");
      query: typeof import("../../packages/ui/src/query-provider");
      toast: typeof import("../../packages/ui/src/use-toast");
    };
    jest.isolateModules(() => {
      Object.assign(modules, {
        React: require("react"),
        server: require("react-dom/server"),
        intl: require("next-intl"),
        api: require("@masarx/api/server"),
        registry: require("../../packages/ui/src/command-registry"),
        page: require("../../packages/ui/src/command-catalog-page"),
        query: require("../../packages/ui/src/query-provider"),
        toast: require("../../packages/ui/src/use-toast"),
      });
    });
    const { React: IsolatedReact, server, intl, api, registry, page, query, toast } = modules;
    (api.createUiServerClient as unknown as jest.Mock).mockReturnValue({
      me: jest.fn().mockResolvedValue({ capabilities: [] }),
      readRegistry: jest.fn().mockResolvedValue({ resources: [] }),
    });
    registry.fetchCommandRegistry.mockResolvedValue({
      commands: [
        {
          key: "shipments.create",
          label: "Create shipment",
          workflow_key: "shipments.create",
          binding_key: "binding-1",
          stage_key: "stage-1",
          schema_category: "resource:shipments",
        },
      ],
      error: null,
    });

    const element = await page.CommandCatalogPage({
      appKey: "console",
      appLabel: "Console",
      testIdPrefix: "console-commands",
      appBasePath: "/console",
    });
    const markup = server.renderToStaticMarkup(
      IsolatedReact.createElement(
        intl.NextIntlClientProvider,
        { locale, messages: catalogs[locale] as unknown as Messages },
        IsolatedReact.createElement(query.QueryProvider, null, IsolatedReact.createElement(toast.ToastHost, null, element)),
      ),
    );

    const fields = catalogs[locale].ui.commandCatalog.fields;
    expect(markup).toMatch(new RegExp(`<dt[^>]*>${fields.bindingStage}</dt><dd[^>]*>binding-1/stage-1</dd>`));
    if (locale === "ar") expect(markup).not.toContain(catalogs.en.ui.commandCatalog.fields.bindingStage);
  });
});
