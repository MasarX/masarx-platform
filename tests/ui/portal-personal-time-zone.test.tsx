const mockRefresh = jest.fn();
jest.mock("@masarx/api", () => ({
  ...jest.requireActual("@masarx/api"),
  createUiClient: jest.fn(),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({
    replace: jest.fn(),
    push: jest.fn(),
    refresh: mockRefresh,
  }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/account",
}));

import { fireEvent, screen, waitFor } from "@testing-library/react";
import { createUiClient } from "@masarx/api";
import { MyTimeZone } from "../../apps/portal/app/account/_parts/my-time-zone";
import { MovePickup } from "../../apps/portal/app/operations/pickups/_parts/move-pickup";
import {
  DisplayTimeZoneProvider,
  TimeZoneProvider,
  useFormat,
} from "../../apps/portal/app/_kit/format";
import { PortalContextProvider } from "../../apps/portal/app/_kit/portal-context";
import { loadMessages } from "../../apps/portal/i18n";
import { resolveUiDisplayTimeZone } from "../../packages/ui/src/i18n";
import { renderWithIntl } from "./test-utils";

const RIYADH = "Asia/Riyadh";
const NEW_YORK = "America/New_York";
// 00:30 on 16 July in Riyadh, 17:30 on 15 July in New York.
const LATE = "2026-07-15T21:30:00Z";

async function show(
  node: React.ReactElement,
  own: string | null,
  answers: Record<string, unknown> = {},
  locale: "en" | "ar" = "en",
) {
  const rpc = jest.fn(async (name: string) => {
    if (answers[name] instanceof Error) throw answers[name];
    return answers[name] ?? { ok: true };
  });
  (createUiClient as unknown as jest.Mock).mockReturnValue({ rpc });
  const display = resolveUiDisplayTimeZone({
    timezone: RIYADH,
    personal_timezone: own,
  });
  await renderWithIntl(
    <PortalContextProvider
      value={{
        basePath: "",
        userId: "u-1",
        timeZone: RIYADH,
        displayTimeZone: display,
        organization: null,
        scopeType: "client",
        scopeId: "c-1",
        capabilities: ["*"],
      }}
    >
      <TimeZoneProvider value={RIYADH}>
        <DisplayTimeZoneProvider value={display}>
          {node}
        </DisplayTimeZoneProvider>
      </TimeZoneProvider>
    </PortalContextProvider>,
    {
      locale,
      messages: (await loadMessages(locale)) as Record<string, unknown>,
    },
  );
  return rpc;
}

function Times() {
  const format = useFormat();
  return (
    <ul>
      {[
        format.dateTime(LATE),
        format.time(LATE),
        format.window(LATE, "2026-07-15T22:30:00Z"),
        format.date(LATE),
        format.day(LATE),
        format.date("2026-07-16"),
      ].map((text, index) => (
        <li key={index}>{text}</li>
      ))}
    </ul>
  );
}
const shown = () =>
  screen
    .getAllByRole("listitem")
    .map((item) => item.textContent?.replace(/\u202f/g, " "));

beforeEach(() => mockRefresh.mockClear());
beforeAll(() => {
  // jsdom has no randomUUID.
  Object.defineProperty(globalThis.crypto, "randomUUID", {
    configurable: true,
    value: () => "00000000-0000-4000-8000-000000000001",
  });
});

it("shows clock times in the own zone and days in the zone of the organization", async () => {
  await show(<Times />, NEW_YORK);
  const [dateTime, time, window, ...days] = shown();
  expect(dateTime).toMatch(/Jul 15.*5:30 PM/);
  expect(time).toBe("5:30 PM");
  expect(window).toMatch(/Jul 15.*5:30.*6:30 PM/);
  expect(days).toEqual(["Jul 16, 2026", "Thu, Jul 16", "Jul 16, 2026"]);
});

it.each([null, "Not/A_Zone"])(
  "follows the organization when the own zone is %s",
  async (own) => {
    await show(<Times />, own);
    expect(shown().slice(0, 2)).toEqual([
      expect.stringMatching(/Jul 16.*12:30 AM/),
      "12:30 AM",
    ]);
  },
);

it.each([
  [null, 0],
  [NEW_YORK, 1],
])(
  "saves a typed pickup time in the zone of the organization when the own zone is %s",
  async (own, notes) => {
    const row = {
      shipment_id: "s-1",
      requested_window_start_at: "2026-07-16T07:00:00Z",
      requested_window_end_at: "2026-07-16T09:00:00Z",
    };
    const rpc = await show(
      <MovePickup
        row={row}
        title="P-1"
        onClose={jest.fn()}
        onDone={async () => {}}
      />,
      own,
    );
    expect(screen.getByLabelText(/start|from/i)).toHaveValue(
      "2026-07-16T10:00",
    );
    expect(
      screen.queryAllByText("Times here are in Saudi Arabia Time."),
    ).toHaveLength(notes);
    fireEvent.change(screen.getByLabelText(/start|from/i), {
      target: { value: "2026-07-16T11:00" },
    });
    fireEvent.change(document.getElementById("move-reason")!, {
      target: { value: "Later" },
    });
    fireEvent.submit(document.querySelector("form")!);
    await waitFor(() =>
      expect(rpc).toHaveBeenCalledWith("portal_pickup_reschedule_v1", {
        p_input: expect.objectContaining({
          window_start_at: "2026-07-16T08:00:00.000Z",
          window_end_at: "2026-07-16T09:00:00.000Z",
        }),
      }),
    );
  },
);

it("starts as the organization zone, saves a choice and draws the page again", async () => {
  const rpc = await show(<MyTimeZone />, null, {
    my_timezone_v1: { timezone: null, organization_timezone: RIYADH },
    my_timezone_set_v1: { timezone: NEW_YORK, organization_timezone: RIYADH },
  });
  const field = await screen.findByLabelText("Show times in");
  expect(field).toHaveDisplayValue("Same as organization (Saudi Arabia Time)");
  fireEvent.change(field, { target: { value: NEW_YORK } });
  await waitFor(() => expect(mockRefresh).toHaveBeenCalledTimes(1));
  expect(rpc).toHaveBeenCalledWith("my_timezone_set_v1", {
    p_timezone: NEW_YORK,
  });
  expect(field).toHaveValue(NEW_YORK);
  expect(screen.getByRole("status")).toHaveTextContent("Saved");
});

it("says in Arabic that a choice was not saved, and keeps the old one", async () => {
  await show(
    <MyTimeZone />,
    null,
    {
      my_timezone_v1: { timezone: null, organization_timezone: RIYADH },
      my_timezone_set_v1: new Error("my_account:invalid_timezone"),
    },
    "ar",
  );
  const field = await screen.findByLabelText("عرض الأوقات حسب");
  fireEvent.change(field, { target: { value: NEW_YORK } });
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "لم تُحفظ المنطقة الزمنية",
  );
  expect(field).toHaveValue("");
  expect(mockRefresh).not.toHaveBeenCalled();
});
