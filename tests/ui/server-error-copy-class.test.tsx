import * as React from "react";
import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import { unwrapMessagesImport } from "@masarx/config";
import { createUiServerClient } from "@masarx/api/server";
import { revalidatePath } from "next/cache";
import * as enRaw from "../../packages/config/messages/en.json";
import * as arRaw from "../../packages/config/messages/ar.json";
import { CustomerShipmentChangesPage } from "../../packages/ui/src/customer-shipment-changes-page";
import { PdfPreview } from "../../packages/ui/src/label-designer/pdf-preview-document";
import { MarketplaceRequestCreatePage } from "../../packages/ui/src/marketplace-request-create-page";
import { withMutationToast } from "../../packages/ui/src/mutation-toast";
import { useOperationMatches } from "../../packages/ui/src/workflow-canvas/palette/use-operation-matches";
import { renderWithIntl } from "./test-utils";

// #1527: a refused reply or thrown value shows translated copy and an opaque reference, never its own message or code.
// On origin/main each of these sites showed the raw message or code.

let mockLocale = "en";
const mockListResource = jest.fn();
const mockForms: Array<Record<string, unknown>> = [];
type DocumentProps = { onLoadError: (error: Error) => void };
const mockDocuments: DocumentProps[] = [];

jest.mock("@masarx/config", () => ({ ...jest.requireActual("@masarx/config"), getPublicConfig: () => ({ locale: mockLocale }) }));
jest.mock("@masarx/api", () => ({ ...jest.requireActual("@masarx/api"), createUiClient: () => ({ listResource: mockListResource, rpc: jest.fn() }) }));
jest.mock("@masarx/api/server", () => ({ createUiServerClient: jest.fn() }));
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("next/navigation", () => ({
  usePathname: () => "/console",
  useRouter: () => ({ refresh: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("../../packages/ui/src/command-registry", () => ({ fetchCommandRegistry: jest.fn() }));
// The page hands its detail footer to ResourcePage; the test renders that footer directly.
jest.mock("../../packages/ui/src/resource-page", () => ({ ResourcePage: () => null }));
// The create form records its props so the server action can be called directly.
jest.mock("../../packages/ui/src/marketplace-request-create-form", () => ({
  MarketplaceRequestCreateForm: (props: Record<string, unknown>) => {
    mockForms.push(props);
    return null;
  },
}));
jest.mock("react-pdf", () => ({
  pdfjs: { version: "fixture", GlobalWorkerOptions: { workerSrc: "" } },
  Document: (props: DocumentProps) => { mockDocuments.push(props); return <div />; },
  Page: () => <div />,
}));
jest.mock("../../packages/ui/src/label-designer/pdf-worker-url.mjs", () => ({ __esModule: true, default: "/fixture-worker.mjs" }));

type Messages = Record<string, unknown>;
const messages = {
  en: unwrapMessagesImport(enRaw as Messages | { default: Messages }),
  ar: unwrapMessagesImport(arRaw as Messages | { default: Messages }),
};

const RAW_MESSAGE = "Synthetic backend detail for row 42";
const RAW_CODE = "SYNTHETIC_INTERNAL_CODE";
const refusal = { message: RAW_MESSAGE, code: RAW_CODE, correlation_id: "0f8fad5b-d9cb-469f-a165-70867728950e" };

// Expected copy is written out per language, never read from the catalogs.
const copy = {
  en: {
    reference: "Reference: ",
    isolate: ["", ""],
    mutationTitle: "Operation failed",
    mutationDescription: "Something went wrong. Try again.",
    retry: "Retry",
    requestFailed: "Request creation failed.",
    lastApply: "The last attempt to apply this change failed.",
    paletteDetail: "Change the search or try again in a moment.",
    pdf: "PDF load failed: Failed to load PDF.",
  },
  ar: {
    reference: "المرجع: ",
    isolate: ["⁦", "⁩"],
    mutationTitle: "فشلت العملية",
    mutationDescription: "حدث خطأ ما. حاول مرة أخرى.",
    retry: "أعد المحاولة",
    requestFailed: "تعذّر إنشاء الطلب.",
    lastApply: "تعذّر تطبيق هذا التغيير في المحاولة الأخيرة.",
    paletteDetail: "غيّر البحث أو حاول مرة أخرى بعد قليل.",
    pdf: "فشل تحميل PDF: تعذّر تحميل ملف PDF.",
  },
} as const;

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

function expectNoRawText(value: string) {
  expect(value).not.toContain(RAW_MESSAGE);
  expect(value).not.toContain(RAW_CODE);
}

describe.each(["en", "ar"] as const)("server error copy in %s", (locale) => {
  const c = copy[locale];
  // The reference is matched by its format: the label, then a UUID, isolated inside Arabic text.
  const withReference = (text: string) =>
    new RegExp(`^${escape(text)} ${escape(c.reference)}${c.isolate[0]}${UUID}${c.isolate[1]}$`);

  beforeEach(() => {
    jest.clearAllMocks();
    mockLocale = locale;
    mockForms.length = 0;
    mockDocuments.length = 0;
  });

  test("a failed mutation toast shows copy, reference and retry", async () => {
    const toast = jest.fn();
    const onRetry = jest.fn();
    await expect(withMutationToast(toast, Promise.reject(refusal), { onRetry })).rejects.toBe(refusal);

    expect(toast).toHaveBeenCalledTimes(1);
    const options = toast.mock.calls[0][0];
    expect(options.title).toBe(c.mutationTitle);
    expect(options.description).toMatch(withReference(c.mutationDescription));
    expect(options.action.label).toBe(c.retry);
    options.action.onClick();
    expect(onRetry).toHaveBeenCalledTimes(1);
    expectNoRawText(JSON.stringify(options));
  });

  test("a refused marketplace request create shows copy and reference", async () => {
    jest.mocked(createUiServerClient).mockReturnValue({
      me: jest.fn().mockResolvedValue({ org: { id: "org-1" } }),
      marketplaceRequestKindCatalog: jest.fn().mockResolvedValue({ request_kinds: [{ kind_key: "shipment_batch", label: "Fixture kind" }] }),
      marketplaceCreateRequest: jest.fn().mockResolvedValue({ ok: false, error: refusal }),
    } as unknown as ReturnType<typeof createUiServerClient>);
    const page = await MarketplaceRequestCreatePage({ appBasePath: "/portal", requestsHref: "/portal/marketplace/requests", testIdPrefix: "rc" });
    renderWithIntl(page as React.ReactElement, { locale, messages: messages[locale] }).unmount();

    const data = new FormData();
    data.set("request_kind_key", "shipment_batch");
    data.set("title", "Fixture request");
    data.set("payload_json", "{}");
    const action = mockForms[0]?.action as (state: unknown, form: FormData) => Promise<{ status: string; message: string }>;
    const result = await action({ status: "idle" }, data);

    expect(result.status).toBe("error");
    expect(result.message).toMatch(withReference(c.requestFailed));
    expectNoRawText(result.message);
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  test("a stored apply error on a shipment change shows copy and reference", async () => {
    jest.mocked(createUiServerClient).mockReturnValue({
      me: jest.fn().mockResolvedValue({ capabilities: ["manual_review.resolve"] }),
    } as unknown as ReturnType<typeof createUiServerClient>);
    const element = await CustomerShipmentChangesPage({
      appKey: "console",
      searchParams: {},
      appBasePath: "/console",
      baseHref: "/console/operations/customer-shipment-changes",
      testIdPrefix: "changes",
    });
    const props = element.props as { renderDetailFooter: (args: Record<string, unknown>) => React.ReactNode };
    const detail = {
      status: "resolved",
      status_reason: "applied",
      request_type_key: "location_change",
      changed_fields: [],
      metadata: {
        request_outcome: "applied",
        last_apply_error: refusal,
        before_snapshot: {},
        requested_snapshot: {},
        current_snapshot: {},
      },
    };
    renderWithIntl(<>{props.renderDetailFooter({ detail, detailError: null, detailId: "case-1" })}</>, { locale, messages: messages[locale] });

    expect(screen.getByText(withReference(c.lastApply))).toBeInTheDocument();
    expectNoRawText(document.body.innerHTML);
  });

  test("an unavailable operation library shows copy and reference", async () => {
    mockListResource.mockRejectedValue(refusal);
    const { result } = renderHook(() => useOperationMatches(true, ""));

    await waitFor(() => expect(result.current.error).toMatch(withReference(c.paletteDetail)));
    expectNoRawText(result.current.error ?? "");
  });

  test("a PDF load failure hides the library message", () => {
    const { container } = render(<PdfPreview pdfBase64="ZmFpbA==" testIdPrefix="pdf" />);
    act(() => mockDocuments[mockDocuments.length - 1]!.onLoadError(new Error(RAW_MESSAGE)));

    expect(container).toHaveTextContent(c.pdf);
    expectNoRawText(container.innerHTML);
  });
});
