const mockPush = jest.fn();
const mockReload = jest.fn();
jest.mock("@masarx/api", () => ({
  ...jest.requireActual("@masarx/api"),
  createUiClient: jest.fn(),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: jest.fn(), push: mockPush, refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/",
}));
jest.mock("../../apps/portal/app/_frame/reload", () => ({
  reloadPage: () => mockReload(),
}));

import { randomUUID } from "node:crypto";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createUiClient } from "@masarx/api";
import { getUiDefaults } from "@masarx/config";
import { LanguageSwitch } from "../../apps/portal/app/_frame/language-switch";
import { asLocale } from "../../apps/portal/app/_frame/locale";
import { TimeZoneProvider } from "../../apps/portal/app/_kit/format";
import { PortalContextProvider } from "../../apps/portal/app/_kit/portal-context";
import { NewRequest } from "../../apps/portal/app/help/requests/_parts/request-new";
import { RequestPage } from "../../apps/portal/app/help/requests/_parts/request-view";
import { MovePickup } from "../../apps/portal/app/operations/pickups/_parts/move-pickup";
import { CashList } from "../../apps/portal/app/resources/cod_entries/_parts/cash-list";
import { loadMessages } from "../../apps/portal/i18n";
import { renderWithIntl } from "./test-utils";

if (!globalThis.crypto.randomUUID)
  Object.defineProperty(globalThis.crypto, "randomUUID", { value: randomUUID });
const mockedClient = createUiClient as unknown as jest.Mock;
const CLIENT = "11111111-1111-4111-8111-111111111111";
const SENDER = "22222222-2222-4222-8222-222222222222";
const SHIPMENT = "33333333-3333-4333-8333-333333333333";
const CASE = "44444444-4444-4444-8444-444444444444";
const SUPPORT = ["support.read", "support.write"];

async function show(
  node: React.ReactElement,
  {
    capabilities = SUPPORT,
    scopeType = "client" as string | null,
    scopeId = CLIENT as string | null,
    locale = "en" as "en" | "ar",
  } = {},
) {
  return renderWithIntl(
    <PortalContextProvider
      value={{
        basePath: "",
        timeZone: "Asia/Riyadh",
        organization: null,
        scopeType,
        scopeId,
        capabilities,
      }}
    >
      <TimeZoneProvider value="Asia/Riyadh">{node}</TimeZoneProvider>
    </PortalContextProvider>,
    {
      locale,
      messages: (await loadMessages(locale)) as Record<string, unknown>,
    },
  );
}

beforeEach(() => {
  mockPush.mockReset();
  mockReload.mockReset();
});

describe("a support request", () => {
  const server = (rpc: jest.Mock) =>
    mockedClient.mockReturnValue({
      rpc,
      getResource: jest.fn(async (resource: string) =>
        resource === "senders"
          ? { id: SENDER, client_id: CLIENT }
          : { id: SHIPMENT, tracking_number: "TRK-1" },
      ),
      listResource: jest.fn().mockResolvedValue({ items: [], total: 0 }),
    });
  const send = () => screen.findByTestId("portal-support-request-submit");

  const photo = () => new File(["x"], "damage.png", { type: "image/png" });

  it("sends the details together with a file, and says why a file is refused", async () => {
    const rpc = jest.fn(async (name: string) =>
      name === "create_support_case_v1" ? { support_case_id: CASE } : {},
    );
    server(rpc);
    const sendSupportCaseFile = jest
      .fn()
      .mockRejectedValueOnce(new Error("support_file_limit_reached"))
      .mockResolvedValue({ ok: true });
    Object.assign(mockedClient(), { sendSupportCaseFile });
    await show(<NewRequest shipmentId={null} />);
    const user = userEvent.setup({ applyAccept: false });
    await user.click(
      screen.getByRole("radio", { name: "Damaged or missing item" }),
    );
    await user.type(screen.getByLabelText(/^What happened/), "Box is torn");
    const field = screen.getByLabelText(/^Attach a file/);
    await user.upload(
      field,
      new File(["x"], "page.html", { type: "text/html" }),
    );
    expect(
      screen.getByText("Only JPG, PNG and PDF files can be attached."),
    ).toBeInTheDocument();
    await user.upload(field, photo());
    await user.click(await send());
    expect(
      await screen.findByText(/already has as many files/),
    ).toBeInTheDocument();
    await user.click(await send());
    await waitFor(() =>
      expect(mockPush).toHaveBeenCalledWith(`/help/requests?id=${CASE}`),
    );
    const [first, second] = sendSupportCaseFile.mock.calls.map(
      ([input]) => input,
    );
    expect(first).toMatchObject({ caseId: CASE, body: "Box is torn" });
    expect(first.file.name).toBe("damage.png");
    expect(second.idempotencyKey).toBe(first.idempotencyKey);
    expect(rpc.mock.calls.map(([name]) => name)).toEqual([
      "create_support_case_v1",
    ]);
  });

  it.each([
    ["en" as const, "Attach a file", "Send"],
    ["ar" as const, "إرفاق ملف", "إرسال"],
  ])(
    "shows a message's file and answers with a file alone (%s)",
    async (locale, label, button) => {
      const sendSupportCaseFile = jest.fn().mockResolvedValue({ ok: true });
      mockedClient.mockReturnValue({
        rpc: jest.fn(async (name: string) =>
          name === "support_case_files_v1"
            ? [{ message_id: "m1", file_name: "reply.pdf" }]
            : {},
        ),
        sendSupportCaseFile,
        getResource: jest
          .fn()
          .mockResolvedValue({ id: CASE, status: "open", subject: "Box" }),
        listResource: jest.fn().mockResolvedValue({
          items: [
            { id: "m1", direction: "outbound", body: null },
            { id: "m2", direction: "inbound", body: "Hello" },
          ],
          total: 2,
        }),
      });
      const fetchMock = jest.fn<Promise<unknown>, [string]>(async () => ({
        json: async () => ({ urls: [] }),
      }));
      const original = globalThis.fetch;
      globalThis.fetch = fetchMock as unknown as typeof fetch;
      const close = jest.fn();
      const open = jest
        .spyOn(window, "open")
        .mockReturnValue({ close, location: {} } as unknown as Window);
      try {
        await show(<RequestPage id={CASE} />, { locale });
        const user = userEvent.setup();
        const file = await screen.findByRole("button", { name: /reply\.pdf/ });
        expect(screen.getAllByRole("listitem")[1]).not.toContainElement(file);
        await user.click(file);
        expect(await screen.findByRole("alert")).toBeInTheDocument();
        expect(fetchMock.mock.calls[0]![0]).toBe(
          "/api/resource-download?resource=support_case_file&ids=m1",
        );
        expect(close).toHaveBeenCalled();
        await user.upload(
          screen.getByLabelText(new RegExp(`^${label}`)),
          photo(),
        );
        await user.click(screen.getByRole("button", { name: button }));
        await waitFor(() =>
          expect(sendSupportCaseFile).toHaveBeenCalledWith(
            expect.objectContaining({ caseId: CASE, body: "" }),
          ),
        );
      } finally {
        open.mockRestore();
        globalThis.fetch = original;
      }
    },
  );

  it("names the sender's client and the shipment, then sends the details", async () => {
    const rpc = jest.fn(async (name: string) =>
      name === "create_support_case_v1" ? { support_case_id: CASE } : {},
    );
    server(rpc);
    await show(<NewRequest shipmentId={SHIPMENT} />, {
      scopeType: "sender",
      scopeId: SENDER,
    });
    const user = userEvent.setup();
    await waitFor(() =>
      expect(screen.getByLabelText(/^Tracking number/)).toHaveValue("TRK-1"),
    );
    await user.click(await send());
    expect(screen.getByText("Choose what it is about.")).toBeInTheDocument();
    expect(rpc).not.toHaveBeenCalled();

    await user.click(
      screen.getByRole("radio", { name: "Damaged or missing item" }),
    );
    await user.type(screen.getByLabelText(/^What happened/), "Box is torn");
    await user.click(await send());
    await waitFor(() =>
      expect(mockPush).toHaveBeenCalledWith(`/help/requests?id=${CASE}`),
    );
    expect(rpc.mock.calls).toEqual([
      [
        "create_support_case_v1",
        {
          p_args: {
            client_id: CLIENT,
            sender_id: SENDER,
            subject: "Damaged or missing item",
            priority: "medium",
            channel: "in_app",
            resource_type: "shipment",
            resource_id: SHIPMENT,
            metadata: { tracking_number: "TRK-1" },
            idempotency_key: expect.any(String),
          },
        },
      ],
      [
        "send_support_message_v1",
        {
          p_args: {
            support_case_id: CASE,
            direction: "inbound",
            channel: "in_app",
            body: "Box is torn",
          },
        },
      ],
    ]);
  });

  it("sends only the details again when the request opened without them", async () => {
    let refuse = true;
    const rpc = jest.fn(async (name: string) => {
      if (name === "create_support_case_v1") return { support_case_id: CASE };
      if (refuse) throw new Error("network");
      return {};
    });
    server(rpc);
    await show(<NewRequest shipmentId={null} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("radio", { name: "Invoice or charges" }));
    await user.type(screen.getByLabelText(/^What happened/), "Charged twice");
    await user.click(await send());
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "your text did not reach it",
    );
    expect(mockPush).not.toHaveBeenCalled();
    refuse = false;
    await user.click(await send());
    await waitFor(() => expect(mockPush).toHaveBeenCalled());
    expect(
      rpc.mock.calls.filter(([name]) => name === "create_support_case_v1"),
    ).toHaveLength(1);
    expect(rpc.mock.calls[0]).toEqual([
      "create_support_case_v1",
      { p_args: expect.not.objectContaining({ sender_id: expect.anything() }) },
    ]);
  });

  it("does not open a request for a shipment the person cannot see, or without permission", async () => {
    const rpc = jest.fn();
    server(rpc);
    const { unmount } = await show(<NewRequest shipmentId={null} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("radio", { name: "Delivery problem" }));
    await user.type(screen.getByLabelText(/^Tracking number/), "NOT-MINE");
    await user.type(screen.getByLabelText(/^What happened/), "Late");
    await user.click(await send());
    expect(
      await screen.findByText(/No shipment of yours has this number/),
    ).toBeInTheDocument();
    expect(rpc).not.toHaveBeenCalled();
    unmount();

    await show(<NewRequest shipmentId={null} />, {
      capabilities: ["support.read"],
    });
    expect(
      screen.getByTestId("portal-support-request-denied"),
    ).toBeInTheDocument();
  });

  it("shows the conversation in Arabic and sends a reply", async () => {
    const rpc = jest.fn().mockResolvedValue({});
    mockedClient.mockReturnValue({
      rpc,
      getResource: jest.fn().mockResolvedValue({
        id: CASE,
        subject: "Late",
        status: "in_progress",
      }),
      listResource: jest.fn().mockResolvedValue({
        items: [
          {
            id: "m1",
            direction: "outbound",
            body: "Checking",
            created_at: "2026-12-20T09:00:00Z",
          },
        ],
        total: 1,
      }),
    });
    await show(<RequestPage id={CASE} />, { locale: "ar" });
    const user = userEvent.setup();
    expect(await screen.findByText("Checking")).toBeInTheDocument();
    expect(screen.getByText("قيد المعالجة")).toBeInTheDocument();
    await user.type(screen.getByLabelText("ردّك"), "Thanks");
    await user.click(screen.getByTestId("portal-support-reply-send"));
    await waitFor(() =>
      expect(rpc).toHaveBeenCalledWith("send_support_message_v1", {
        p_args: {
          support_case_id: CASE,
          direction: "inbound",
          channel: "in_app",
          body: "Thanks",
        },
      }),
    );
  });
});

describe("cash on delivery", () => {
  const row = {
    id: "c1",
    currency: "SAR",
    shipment_id: SHIPMENT,
    needs_reconciliation: true,
    metadata: {
      tracking: "TRK-9",
      expected: 100,
      collected: 80,
      discrepancy: -20,
      remitted: 0,
      status: "shortfall",
    },
  };
  beforeEach(() =>
    mockedClient.mockReturnValue({
      listResource: jest.fn().mockResolvedValue({ items: [row], total: 1 }),
    }),
  );

  it("shows what does not match, and payouts to staff only", async () => {
    const { unmount } = await show(<CashList />, {
      capabilities: ["cod.read"],
      scopeType: "sender",
    });
    const table = await screen.findByRole("table");
    expect(await within(table).findByText("TRK-9")).toBeInTheDocument();
    expect(within(table).getByText("Does not match")).toBeInTheDocument();
    expect(within(table).queryByText("Paid out")).toBeNull();
    unmount();
    await show(<CashList />, {
      capabilities: ["cod.read"],
      scopeType: "tenant",
      locale: "ar",
    });
    expect(
      await within(await screen.findByRole("table")).findByText("المحوَّل"),
    ).toBeInTheDocument();
  });

  it("is closed without cod.read", async () => {
    await show(<CashList />, { capabilities: [] });
    expect(screen.getByTestId("portal-resource-blocked")).toBeInTheDocument();
  });
});

describe("moving a pickup", () => {
  const row = {
    shipment_id: SHIPMENT,
    requested_window_start_at: "2026-12-28T09:00:00Z",
    requested_window_end_at: "2026-12-28T11:00:00Z",
  };

  it("sends the new time with its reason, and says why the server refused", async () => {
    const rpc = jest
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        error: { code: "window_outside_wave" },
      })
      .mockResolvedValue({ ok: true });
    mockedClient.mockReturnValue({ rpc });
    const onClose = jest.fn();
    const onDone = jest.fn().mockResolvedValue(undefined);
    await show(
      <MovePickup row={row} title="TRK-1" onClose={onClose} onDone={onDone} />,
      { scopeType: "tenant" },
    );
    const user = userEvent.setup();
    await user.click(screen.getByTestId("portal-pickup-move-submit"));
    expect(screen.getByText("Write why the time changes.")).toBeInTheDocument();
    expect(rpc).not.toHaveBeenCalled();
    await user.type(screen.getByLabelText("Reason"), "Shop closed");
    await user.click(screen.getByTestId("portal-pickup-move-submit"));
    expect(await screen.findByText(/does not fit the run/)).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    await user.click(screen.getByTestId("portal-pickup-move-submit"));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(rpc).toHaveBeenLastCalledWith("pickup_request_reschedule_v1", {
      p_input: {
        pickup_request_id: SHIPMENT,
        window_start_at: "2026-12-28T09:00:00.000Z",
        window_end_at: "2026-12-28T11:00:00.000Z",
        reason: "Shop closed",
        idempotency_key: rpc.mock.calls[0][1].p_input.idempotency_key,
      },
    });
  });
});

describe("the language", () => {
  afterEach(() => {
    delete document.documentElement.dataset.uiLocale;
    document.cookie = "masarx-portal-locale=; path=/; max-age=0";
  });

  it("keeps the choice on the device and loads the page again", async () => {
    await show(<LanguageSwitch />);
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "العربية" }));
    expect(document.cookie).toContain("masarx-portal-locale=ar");
    expect(mockReload).toHaveBeenCalledTimes(1);
    expect(asLocale("ar")).toBe("ar");
    expect(asLocale("../fr")).toBeNull();
  });

  it("shared parts follow the page's language, and the deployment's when the page names none", () => {
    const configured = getUiDefaults().locale;
    document.documentElement.dataset.uiLocale = "ar";
    expect(getUiDefaults().locale).toBe("ar");
    delete document.documentElement.dataset.uiLocale;
    expect(getUiDefaults().locale).toBe(configured);
  });
});
