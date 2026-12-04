const rpcMock = jest.fn();

jest.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: jest.fn(), replace: jest.fn(), push: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/console/resources/shipments",
}));

jest.mock("@masarx/api", () => ({
  ...jest.requireActual("@masarx/api"),
  createUiClient: () => ({ rpc: rpcMock }),
}));

jest.mock("@masarx/auth/browser", () => ({
  createBrowserClient: () => ({
    auth: { getSession: () => Promise.resolve({ data: { session: null }, error: null }) },
  }),
}));

import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BulkActions, type BulkActionDefinition } from "../../packages/ui/src/bulk-actions";
import arMessages from "../../packages/config/messages/ar.json";
import enMessages from "../../packages/config/messages/en.json";
import { renderWithIntl } from "./test-utils";

type Locale = "en" | "ar";

// Expected copy is written out, not read from the catalogs, so a catalog value left in English fails.
const copy = {
  ar: {
    cancelShipment: "إلغاء الشحنة",
    printLabels: "طباعة الملصقات",
    reschedule: "إعادة الجدولة",
    resolution: "إجراء الحل",
    menuName: "فتح قائمة الإجراءات",
    printGroup: "الطباعة",
    rpcGroup: "الأتمتة",
    noRpc: "تنفيذ الإجراء غير مهيأ.",
    confirmTitle: "تأكيد إلغاء الشحنة",
    confirm: "تأكيد",
    cancel: "إلغاء",
    selectOption: "اختر خيارًا",
    lookupLoading: "جارٍ تحميل الخيارات...",
  },
  en: {
    cancelShipment: "Cancel shipment",
    printLabels: "Print labels",
    reschedule: "Reschedule",
    resolution: "Resolution action",
    menuName: "Open actions menu",
    printGroup: "Print",
    rpcGroup: "Automations",
    noRpc: "Action execution is not configured.",
    confirmTitle: "Confirm Cancel shipment",
    confirm: "Confirm",
    cancel: "Cancel",
    selectOption: "Select an option",
    lookupLoading: "Loading lookup options...",
  },
} as const;

// Action labels arrive already localised from the registry rows; the chrome around them comes from the catalogs.
// Four inline actions fill the bar, so print, cancel and reschedule go to the actions menu in two groups.
const menuActions = (locale: Locale): BulkActionDefinition[] => [
  ...Array.from({ length: 4 }, (_, index) => ({
    key: `shipments.navigate_${index}`,
    label: `SHP-${index}`,
    href: "/console/resources/shipments",
    execution: { type: "navigate" as const },
  })),
  {
    key: "shipments.print_labels",
    label: copy[locale].printLabels,
    resourceKey: "shipments",
    execution: { type: "print", rpc: "ui_execute_command_v1" },
  },
  {
    key: "shipments.cancel",
    label: copy[locale].cancelShipment,
    resourceKey: "shipments",
    execution: { type: "rpc", rpc: "ui_execute_command_v1" },
  },
  {
    key: "shipments.reschedule",
    label: copy[locale].reschedule,
    resourceKey: "shipments",
    execution: { type: "rpc" },
  },
];

const lookupAction = (locale: Locale): BulkActionDefinition => ({
  key: "shipments.resolve",
  label: copy[locale].cancelShipment,
  resourceKey: "shipments",
  execution: {
    type: "rpc",
    rpc: "ui_execute_command_v1",
    input_schema: {
      version: 1,
      fields: [
        { key: "resolution_action", label: copy[locale].resolution, type: "lookup", lookup_category: "ndr_action", required: true },
      ],
    },
  },
  selection: { mode: "single", min_count: 1, max_count: 1 },
});

let previousLocale: string | undefined;

beforeEach(() => {
  previousLocale = process.env.NEXT_PUBLIC_LOCALE;
  rpcMock.mockReset();
});

afterEach(() => {
  if (previousLocale === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
  else process.env.NEXT_PUBLIC_LOCALE = previousLocale;
});

const renderActions = (locale: Locale, actions: BulkActionDefinition[]) => {
  process.env.NEXT_PUBLIC_LOCALE = locale;
  return renderWithIntl(<BulkActions actions={actions} selectedIds={["shipment-1"]} testIdPrefix="ship" />, {
    locale,
    messages: locale === "ar" ? arMessages : enMessages,
  });
};

describe.each(["ar", "en"] as const)("shipment bulk actions in %s", (locale) => {
  const text = copy[locale];

  test("names the actions menu, its groups, a disabled reason and the confirmation", async () => {
    const user = userEvent.setup();
    renderActions(locale, menuActions(locale));

    const menu = await screen.findByRole("button", { name: text.menuName });
    await waitFor(() => expect(menu).toBeEnabled());
    await user.click(menu);
    expect(await screen.findByText(text.printGroup)).toBeInTheDocument();
    expect(screen.getByText(text.rpcGroup)).toBeInTheDocument();
    const reschedule = screen.getByTestId("ship-bulk-actions-menu-action-shipments.reschedule");
    expect(reschedule).toHaveAttribute("title", text.noRpc);
    expect(within(reschedule).getByText(text.noRpc).parentElement).toHaveClass("text-start");

    await user.click(screen.getByTestId("ship-bulk-actions-menu-action-shipments.cancel"));
    const dialog = await screen.findByTestId("ship-bulk-actions-confirm-dialog");
    expect(within(dialog).getByText(text.confirmTitle)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: text.confirm })).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: text.cancel })).toBeInTheDocument();
  });

  test("prompts for a lookup choice while the options load", async () => {
    rpcMock.mockReturnValue(new Promise(() => undefined));
    const user = userEvent.setup();
    renderActions(locale, [lookupAction(locale)]);

    const action = await screen.findByRole("button", { name: text.cancelShipment });
    await waitFor(() => expect(action).toBeEnabled());
    await user.click(action);
    const combobox = await screen.findByRole("combobox", { name: text.resolution });
    expect(within(combobox).getByRole("option", { name: text.selectOption })).toBeInTheDocument();
    expect(await screen.findByText(text.lookupLoading)).toBeInTheDocument();
  });
});
