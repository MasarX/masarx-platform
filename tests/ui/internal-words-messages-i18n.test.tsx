import * as React from "react";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { unwrapMessagesImport } from "@masarx/config";
import * as arRaw from "../../packages/config/messages/ar.json";
import * as enRaw from "../../packages/config/messages/en.json";
import { ShipmentManualCreateForm } from "../../packages/ui/src/shipment-manual-create-form";
import { renderWithIntl } from "./test-utils";

// #739: visible messages say what happened in user words, never internal terms.
let mockLocale = "en";
const push = jest.fn();
const createShipment = jest.fn();
const rpc = jest.fn();

jest.mock("@masarx/config", () => ({ ...jest.requireActual("@masarx/config"), getPublicConfig: () => ({ locale: mockLocale }) }));

jest.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));

jest.mock("@masarx/api", () => ({
  ...jest.requireActual("@masarx/api"),
  createUiClient: () => ({ createShipment, rpc }),
  isRetriableNetworkError: () => false,
  isRetriableSupabaseError: () => false,
}));

jest.mock("../../packages/ui/src/use-unsaved-changes", () => ({ useUnsavedChangesGuard: () => undefined }));

jest.mock("../../packages/ui/src/use-toast", () => ({
  ...jest.requireActual("../../packages/ui/src/use-toast"),
  useToast: () => ({ toast: jest.fn() }),
}));

type Messages = Record<string, unknown>;
type Catalog = {
  ui: {
    customerShipmentChanges: Record<string, string>;
    resourcePage: { errors: Record<string, string> };
    shipmentCreate: Record<string, string>;
  };
};
const catalogs = {
  en: unwrapMessagesImport(enRaw as Messages | { default: Messages }) as Catalog,
  ar: unwrapMessagesImport(arRaw as Messages | { default: Messages }) as Catalog,
};
const locales = ["en", "ar"] as const;
const RLM = "‏";
const INTERNAL_WORDS = /readback|read-back|canonical|backend|registry|manual_review|capability|\bRPC\b|\bAPI\b/i;

const approved = {
  en: {
    readbackMessage: "{message} Saved details: {facts}.",
    readbackMismatch: "The review was sent, but the saved change could not be confirmed. Reload to check its status.",
    noReviewPermission: "You don't have permission to review shipment changes.",
    loadRegistry: "Unable to load this page.",
    savedUnconfirmed: "We couldn't confirm the saved shipment yet. Check again before continuing.",
  },
  ar: {
    readbackMessage: "{message} التفاصيل المحفوظة: {facts}.",
    readbackMismatch: "أُرسلت المراجعة، لكن تعذّر تأكيد التغيير المحفوظ. أعد التحميل للتحقق من حالته.",
    noReviewPermission: "ليست لديك صلاحية مراجعة تغييرات الشحنات.",
    loadRegistry: `${RLM}تعذّر تحميل هذه الصفحة.`,
    savedUnconfirmed: `${RLM}تعذّر تأكيد الشحنة المحفوظة بعد. تحقّق مرة أخرى قبل المتابعة.`,
  },
};

function catalogMessages(locale: (typeof locales)[number]) {
  const { customerShipmentChanges, resourcePage, shipmentCreate } = catalogs[locale].ui;
  return {
    readbackMessage: customerShipmentChanges.readbackMessage,
    readbackMismatch: customerShipmentChanges.readbackMismatch,
    noReviewPermission: customerShipmentChanges.noReviewPermission,
    loadRegistry: resourcePage.errors.loadRegistry,
    savedUnconfirmed: shipmentCreate.savedUnconfirmed,
  };
}

beforeEach(() => {
  push.mockReset();
  createShipment.mockReset();
  rpc.mockReset();
  mockLocale = "en";
});

describe.each(locales)("visible messages in %s", (locale) => {
  test("the five messages use the approved wording", () => {
    expect(catalogMessages(locale)).toEqual(approved[locale]);
  });

  test("no message uses an internal word", () => {
    for (const text of Object.values(catalogMessages(locale))) expect(text).not.toMatch(INTERNAL_WORDS);
  });

  test.each([
    ["the saved shipment is not yet visible", () => rpc.mockResolvedValueOnce({ visible: false })],
    ["the confirmation check fails", () => rpc.mockRejectedValueOnce(new Error("synthetic check failure"))],
  ])("a saved but unconfirmed shipment shows the catalog message when %s", async (_label, arrange) => {
    mockLocale = locale;
    createShipment.mockResolvedValue({ shipment_id: "shipment-1", operation: "inserted",
      workflow_run_id: "run-1", workflow_status: "completed", correlation_id: "correlation-1" });
    arrange();
    const user = userEvent.setup();
    renderWithIntl(<ShipmentManualCreateForm appBasePath="/console" requirePersistedReadback
      organizationId="org-1" accessScope={{ scope_type: "client", scope_id: "client-1" }}
      capabilities={["shipments.write"]} capabilityWrite="shipments.write"
      testIdPrefix="saved" serviceOfferings={[{ id: "offering-1", displayName: "Example delivery", serviceLevelKey: "standard" }]} />,
    { locale, messages: catalogs[locale] as unknown as Messages });
    await user.type(screen.getByTestId("saved-service-type"), "delivery");
    await user.selectOptions(screen.getByTestId("saved-service-offering"), "offering-1");
    await user.click(screen.getByTestId("saved-submit"));

    const alert = await screen.findByTestId("saved-error");
    await waitFor(() => expect(alert).toHaveTextContent(approved[locale].savedUnconfirmed.replace(RLM, "")));
    expect(alert.textContent).not.toMatch(INTERNAL_WORDS);
    expect(push).not.toHaveBeenCalled();
  });
});
