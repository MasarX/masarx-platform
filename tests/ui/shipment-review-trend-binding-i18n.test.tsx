import * as React from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { unwrapMessagesImport } from "@masarx/config";
import * as arRaw from "../../packages/config/messages/ar.json";
import * as enRaw from "../../packages/config/messages/en.json";
import { TrendChart } from "../../packages/ui/src/charts/trend-chart";
import { CustomerShipmentChangeReviewForm } from "../../packages/ui/src/customer-shipment-change-review-form";
import { CustomerShipmentChangesPage } from "../../packages/ui/src/customer-shipment-changes-page";
import { createUiServerClient } from "@masarx/api/server";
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

// The page test reads the props the page hands to ResourcePage, so the list itself is not rendered.
jest.mock("../../packages/ui/src/resource-page", () => ({ ResourcePage: () => null }));

type Messages = Record<string, unknown>;
type Catalog = {
  ui: {
    customerShipmentChanges: Record<string, string>;
    charts: Record<string, string>;
    commandCatalog: { fields: Record<string, string> };
    shipmentAmendCancel: Record<string, string>;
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
    ].join(locale === "ar" ? "، و" : ", ");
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

type PageText = Record<"tabs" | "requestTypes" | "columns" | "sections" | "decisions" | "fields", Record<string, string>>;
type PageProps = {
  description: string;
  headerActions: React.ReactElement;
  renderDetailFooter: (args: { detail: Record<string, unknown>; detailError: null; detailId: string }) => React.ReactElement;
};

const pageText = (locale: Locale) => catalogs[locale].ui.customerShipmentChanges as unknown as PageText;

const pendingDetail = {
  status: "open",
  request_type_key: "reschedule_date",
  request_outcome: "pending_review",
  shipment_status_snapshot: "out_for_delivery",
  changed_fields: ["promised_delivery_date", "address.landmark", "notes"],
  metadata: {
    before_snapshot: { promised_delivery_date: "2026-12-02", address: { landmark: "Blue gate" } },
    requested_snapshot: { promised_delivery_date: "2026-12-04", address: { landmark: "Blue gate" } },
    current_snapshot: { promised_delivery_date: "2026-12-02" },
  },
};

const appliedDetail = {
  status: "resolved",
  status_reason: "applied",
  request_type_key: "location_change",
  changed_fields: ["address.map_pin.lat", "address.map_pin.lng"],
  metadata: {
    request_outcome: "applied",
    review_reason: "Synthetic reason",
    last_apply_error: { code: "E1", message: "synthetic" },
    before_snapshot: { address: { map_pin: { lat: "24.70", lng: "46.60" } } },
    requested_snapshot: { address: { map_pin: { lat: "24.71", lng: "46.61" } } },
    current_snapshot: { address: { map_pin: { lat: "24.71", lng: "46.61" } } },
  },
};

async function loadPage(locale: Locale, me: () => Promise<unknown>) {
  mockLocale = locale;
  (createUiServerClient as unknown as jest.Mock).mockReturnValue({ me: jest.fn(me) });
  const element = await CustomerShipmentChangesPage({
    appKey: "console",
    searchParams: {},
    appBasePath: "/console",
    baseHref: "/console/operations/customer-shipment-changes",
    testIdPrefix: "changes",
  });
  return element.props as PageProps;
}

function renderFooter(locale: Locale, props: PageProps, detail: Record<string, unknown>) {
  return renderWithIntl(
    <>
      {props.headerActions}
      {props.renderDetailFooter({ detail, detailError: null, detailId: "case-1" })}
    </>,
    { locale, messages: catalogs[locale] as unknown as Messages },
  );
}

const reviewer = async () => ({ capabilities: ["manual_review.resolve"] });

describe("Customer shipment changes page text", () => {
  test.each(locales)("tabs, sections, columns, fields and decisions come from the catalog in %s", async (locale) => {
    const text = catalogs[locale].ui.customerShipmentChanges;
    const page = pageText(locale);
    const props = await loadPage(locale, reviewer);
    expect(props.description).toBe(text.pageDescription);
    renderFooter(locale, props, pendingDetail);

    for (const key of ["needsReview", "applied", "rejected", "all"]) {
      expect(screen.getByRole("link", { name: page.tabs[key] })).toBeInTheDocument();
    }
    expect(screen.getAllByText(page.tabs.needsReview)).toHaveLength(2);
    expect(screen.getByText(page.requestTypes.rescheduleDate)).toBeInTheDocument();
    for (const key of ["changeReview", "changeReviewDescription", "reviewerAction", "reviewerActionDescription"]) {
      expect(screen.getByText(page.sections[key])).toBeInTheDocument();
    }
    for (const key of ["before", "requested", "current"]) expect(screen.getByText(page.columns[key])).toBeInTheDocument();
    // Each changed field labels its badge and one row in each of the three columns.
    expect(screen.getAllByText(catalogs[locale].ui.shipmentAmendCancel.promisedDeliveryDate)).toHaveLength(4);
    expect(screen.getAllByText(page.fields.landmark)).toHaveLength(4);
    expect(screen.getAllByText(page.fields.customerNotes)).toHaveLength(4);
    expect(screen.getAllByText(text.notAvailable)).toHaveLength(4);
    expect(screen.getByText(fill(text.shipmentStatus, { status: "out_for_delivery" }))).toBeInTheDocument();
    expect(screen.getByTestId("changes-review-approve")).toHaveTextContent(page.decisions.approve);
    expect(screen.getByTestId("changes-review-reject")).toHaveTextContent(page.decisions.reject);

    if (locale === "ar") {
      const en = pageText("en");
      for (const english of [en.sections.changeReview, en.columns.before, en.tabs.needsReview, en.decisions.approve, en.fields.landmark, catalogs.en.ui.customerShipmentChanges.notAvailable]) {
        expect(document.body).not.toHaveTextContent(english);
      }
    }
  });

  test.each(locales)("an applied change shows the catalog outcome, reason and last error in %s", async (locale) => {
    const text = catalogs[locale].ui.customerShipmentChanges;
    const page = pageText(locale);
    renderFooter(locale, await loadPage(locale, reviewer), appliedDetail);

    expect(screen.getAllByText(page.tabs.applied)).toHaveLength(2);
    expect(screen.getByText(page.requestTypes.locationChange)).toBeInTheDocument();
    expect(screen.getByText(page.columns.currentApplied)).toBeInTheDocument();
    expect(screen.getAllByText(page.fields.mapPin)).toHaveLength(4);
    expect(screen.getByText(fill(text.reviewReasonValue, { reason: "Synthetic reason" }))).toBeInTheDocument();
    expect(screen.getByText({ en: "The last attempt to apply this change failed.", ar: "تعذّر تطبيق هذا التغيير في المحاولة الأخيرة." }[locale])).toBeInTheDocument();
    expect(document.body.innerHTML).not.toMatch(/synthetic|\bE1\b/);
    expect(screen.getByTestId("changes-review-blocked")).toHaveTextContent(text.alreadyResolved);
  });

  test.each(locales)("a reviewer without access or profile gets the catalog message in %s", async (locale) => {
    const text = catalogs[locale].ui.customerShipmentChanges;
    const denied = renderFooter(locale, await loadPage(locale, async () => ({ capabilities: [] })), pendingDetail);
    expect(screen.getByTestId("changes-review-blocked")).toHaveTextContent(text.noReviewPermission);
    denied.unmount();

    renderFooter(
      locale,
      await loadPage(locale, async () => {
        throw new Error("synthetic profile failure");
      }),
      pendingDetail,
    );
    const blocked = screen.getByTestId("changes-review-blocked");
    expect(blocked).toHaveTextContent(fill(text.reviewerUnavailable, { error: text.profileLoadFailed }));
    expect(blocked).not.toHaveTextContent("synthetic profile failure");
  });
});

describe("Customer shipment change wording", () => {
  const values = (tree: unknown): string[] =>
    typeof tree === "string" ? [tree] : Object.values(tree as Record<string, unknown>).flatMap(values);

  test("user-facing text names no internal terms", () => {
    // Existing tests pin these three English texts, so they keep their wording until those tests change.
    const pinned = ["readbackMessage", "readbackMismatch", "noReviewPermission"];
    const text = Object.entries(catalogs.en.ui.customerShipmentChanges).filter(([key]) => !pinned.includes(key));
    for (const value of values(Object.fromEntries(text))) {
      expect(value).not.toMatch(/canonical|readback|backend|engine|capability|manual_review/i);
    }
  });
});
