import { screen } from "@testing-library/react";
import { unwrapMessagesImport } from "@masarx/config";
import * as enRaw from "../../packages/config/messages/en.json";
import * as arRaw from "../../packages/config/messages/ar.json";
import * as consoleArRaw from "../../apps/console/messages/ar.json";
import { createUiServerClient } from "@masarx/api/server";
import { PickupRequestsPage } from "../../packages/ui/src/pickup-requests-page";
import { PickupWavesPage } from "../../packages/ui/src/pickup-waves-page";
import { loadPickupLookups } from "../../packages/ui/src/pickup-lookups";
import {
  loadPickupAssignmentOptions,
  loadPickupRequestRows,
  loadPickupWaveRows,
} from "../../packages/ui/src/pickup-page-shared";
import { renderWithIntl } from "./test-utils";

type Messages = Record<string, unknown>;
type MessagesImport = Messages | { default: Messages };
type Ledger = {
  emptyTitle: string;
  emptyDescription: string;
  emptyDescriptionReadOnly: string;
};
type Catalog = { ui: Record<string, { ledger: Ledger }> };
const en = unwrapMessagesImport(enRaw as MessagesImport) as Catalog;
const ar = unwrapMessagesImport(arRaw as MessagesImport) as Catalog;
const arMessages = {
  ...ar,
  ...unwrapMessagesImport(consoleArRaw as MessagesImport),
};

jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("@masarx/api/server", () => ({ createUiServerClient: jest.fn() }));
jest.mock("../../packages/ui/src/pickup-lookups", () => ({
  loadPickupLookups: jest.fn(),
}));
jest.mock("../../packages/ui/src/pickup-page-shared", () => ({
  ...jest.requireActual("../../packages/ui/src/pickup-page-shared"),
  loadPickupRequestRows: jest.fn(),
  loadPickupWaveRows: jest.fn(),
  loadPickupAssignmentOptions: jest.fn(),
}));

const me = jest.fn();
beforeEach(() => {
  jest.clearAllMocks();
  (createUiServerClient as jest.Mock).mockReturnValue({ me });
  (loadPickupRequestRows as jest.Mock).mockResolvedValue({
    rows: [],
    error: null,
  });
  (loadPickupWaveRows as jest.Mock).mockResolvedValue({
    rows: [],
    error: null,
  });
  (loadPickupAssignmentOptions as jest.Mock).mockResolvedValue({
    options: { branches: [], drivers: [], vehicles: [], partners: [] },
    error: null,
  });
  (loadPickupLookups as jest.Mock).mockResolvedValue({
    error: null,
    options: {
      clients: [],
      senders: [],
      branches: [],
      drivers: [],
      vehicles: [],
      shipments: [],
    },
  });
});

async function inLocale(locale: string, run: () => Promise<void>) {
  const originalLocale = process.env.NEXT_PUBLIC_LOCALE;
  process.env.NEXT_PUBLIC_LOCALE = locale;
  try {
    await run();
  } finally {
    if (originalLocale === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
    else process.env.NEXT_PUBLIC_LOCALE = originalLocale;
  }
}

const locales = [
  { locale: "en", catalog: en, messages: undefined },
  { locale: "ar", catalog: ar, messages: arMessages },
] as const;
const props = {
  appKey: "console" as const,
  appBasePath: "/console",
  searchParams: {},
  testIdPrefix: "pickup",
};
const emptyState = '[data-state="empty"]';

// #2263: the empty ledger tells only users who can create to create the first record.
describe.each([
  {
    page: "Pickup requests",
    namespace: "pickupRequests",
    capability: "shipments.write",
    load: PickupRequestsPage,
  },
  {
    page: "Pickup waves",
    namespace: "pickupWaves",
    capability: "fleet.write",
    load: PickupWavesPage,
  },
])("$page empty ledger", ({ namespace, capability, load }) => {
  test("read-only users get no create instruction; users who can create keep it, in EN and AR", async () => {
    for (const { locale, catalog, messages } of locales) {
      const ledger = catalog.ui[namespace].ledger;
      expect(ledger.emptyDescriptionReadOnly).toBeTruthy();
      expect(ledger.emptyDescriptionReadOnly).not.toBe(ledger.emptyDescription);

      for (const canWrite of [false, true]) {
        await inLocale(locale, async () => {
          me.mockResolvedValue({
            org: { id: "tenant" },
            capabilities: canWrite ? [capability] : [],
          });
          const view = renderWithIntl(
            await load(props),
            messages ? { locale, messages } : { locale },
          );
          const empty = screen
            .getByText(ledger.emptyTitle)
            .closest(emptyState) as HTMLElement;

          expect(empty).toBeVisible();
          expect(empty).toHaveTextContent(
            canWrite
              ? ledger.emptyDescription
              : ledger.emptyDescriptionReadOnly,
          );
          expect(empty).not.toHaveTextContent(
            canWrite
              ? ledger.emptyDescriptionReadOnly
              : ledger.emptyDescription,
          );
          if (canWrite)
            expect(
              screen.queryByTestId("pickup-blocked"),
            ).not.toBeInTheDocument();
          else expect(screen.getByTestId("pickup-blocked")).toBeInTheDocument();
          view.unmount();
        });
      }
    }
  });
});
