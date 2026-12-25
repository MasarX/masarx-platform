import * as appEn from "../messages/en.json";
import * as appAr from "../messages/ar.json";
import type { AbstractIntlMessages } from "next-intl";
import { createLoadMessages, type SupportedLocale } from "../../shared/i18n/load-messages";
import { mergeIntlMessages, unwrapMessages, type MessagesImport } from "../../shared/i18n/messages";
import * as enKit from "../messages/areas/en/kit.json";
import * as enFrame from "../messages/areas/en/frame.json";
import * as enHome from "../messages/areas/en/home.json";
import * as enShipments from "../messages/areas/en/shipments.json";
import * as enShipment from "../messages/areas/en/shipment.json";
import * as enCreate from "../messages/areas/en/shipment-create.json";
import * as enImport from "../messages/areas/en/import.json";
import * as enLabels from "../messages/areas/en/labels.json";
import * as enSupport from "../messages/areas/en/support.json";
import * as enRequests from "../messages/areas/en/requests.json";
import * as enCash from "../messages/areas/en/cash.json";
import * as enMoney from "../messages/areas/en/money.json";
import * as enTrack from "../messages/areas/en/track.json";
import * as enSignin from "../messages/areas/en/signin.json";
import * as enMarketplace from "../messages/areas/en/marketplace.json";
import * as enProvider from "../messages/areas/en/provider.json";
import * as enContracts from "../messages/areas/en/contracts.json";
import * as enOperations from "../messages/areas/en/operations.json";
import * as enChanges from "../messages/areas/en/changes.json";
import * as enPickups from "../messages/areas/en/pickups.json";
import * as enTransfers from "../messages/areas/en/transfers.json";
import * as enReviews from "../messages/areas/en/reviews.json";
import * as enTemplates from "../messages/areas/en/templates.json";
import * as enRuns from "../messages/areas/en/runs.json";
import * as enSettings from "../messages/areas/en/settings.json";
import * as enMapping from "../messages/areas/en/mapping.json";
import * as enDesigner from "../messages/areas/en/designer.json";
import * as enTrace from "../messages/areas/en/trace.json";
import * as enAccount from "../messages/areas/en/account.json";
import * as arKit from "../messages/areas/ar/kit.json";
import * as arFrame from "../messages/areas/ar/frame.json";
import * as arHome from "../messages/areas/ar/home.json";
import * as arShipments from "../messages/areas/ar/shipments.json";
import * as arShipment from "../messages/areas/ar/shipment.json";
import * as arCreate from "../messages/areas/ar/shipment-create.json";
import * as arImport from "../messages/areas/ar/import.json";
import * as arLabels from "../messages/areas/ar/labels.json";
import * as arSupport from "../messages/areas/ar/support.json";
import * as arRequests from "../messages/areas/ar/requests.json";
import * as arCash from "../messages/areas/ar/cash.json";
import * as arMoney from "../messages/areas/ar/money.json";
import * as arTrack from "../messages/areas/ar/track.json";
import * as arSignin from "../messages/areas/ar/signin.json";
import * as arMarketplace from "../messages/areas/ar/marketplace.json";
import * as arProvider from "../messages/areas/ar/provider.json";
import * as arContracts from "../messages/areas/ar/contracts.json";
import * as arOperations from "../messages/areas/ar/operations.json";
import * as arChanges from "../messages/areas/ar/changes.json";
import * as arPickups from "../messages/areas/ar/pickups.json";
import * as arTransfers from "../messages/areas/ar/transfers.json";
import * as arReviews from "../messages/areas/ar/reviews.json";
import * as arTemplates from "../messages/areas/ar/templates.json";
import * as arRuns from "../messages/areas/ar/runs.json";
import * as arSettings from "../messages/areas/ar/settings.json";
import * as arMapping from "../messages/areas/ar/mapping.json";
import * as arDesigner from "../messages/areas/ar/designer.json";
import * as arTrace from "../messages/areas/ar/trace.json";
import * as arAccount from "../messages/areas/ar/account.json";

export type AppLocale = SupportedLocale;

/** One file per Portal area and language, read as `portal.<area>`. */
function areaMessages(areas: Record<string, unknown>): AbstractIntlMessages {
  return {
    portal: Object.fromEntries(
      Object.entries(areas).map(([area, messages]) => [area, unwrapMessages(messages as MessagesImport)])
    ),
  } as AbstractIntlMessages;
}

const enAreas = areaMessages({
  kit: enKit,
  frame: enFrame,
  home: enHome,
  shipments: enShipments,
  shipment: enShipment,
  create: enCreate,
  import: enImport,
  labels: enLabels,
  support: enSupport,
  requests: enRequests,
  cash: enCash,
  money: enMoney,
  track: enTrack,
  signin: enSignin,
  marketplace: enMarketplace,
  provider: enProvider,
  contracts: enContracts,
  operations: enOperations,
  changes: enChanges,
  pickups: enPickups,
  transfers: enTransfers,
  reviews: enReviews,
  templates: enTemplates,
  runs: enRuns,
  settings: enSettings,
  mapping: enMapping,
  designer: enDesigner,
  trace: enTrace,
  account: enAccount,
});

const arAreas = areaMessages({
  kit: arKit,
  frame: arFrame,
  home: arHome,
  shipments: arShipments,
  shipment: arShipment,
  create: arCreate,
  import: arImport,
  labels: arLabels,
  support: arSupport,
  requests: arRequests,
  cash: arCash,
  money: arMoney,
  track: arTrack,
  signin: arSignin,
  marketplace: arMarketplace,
  provider: arProvider,
  contracts: arContracts,
  operations: arOperations,
  changes: arChanges,
  pickups: arPickups,
  transfers: arTransfers,
  reviews: arReviews,
  templates: arTemplates,
  runs: arRuns,
  settings: arSettings,
  mapping: arMapping,
  designer: arDesigner,
  trace: arTrace,
  account: arAccount,
});

/** The shared sign-in form, in the Portal's words. */
const signInWords = (messages: unknown) =>
  ({ ui: { auth: { signIn: unwrapMessages(messages as MessagesImport) } } }) as AbstractIntlMessages;

const portalMessages = (app: unknown, areas: AbstractIntlMessages, signIn: unknown) =>
  mergeIntlMessages(mergeIntlMessages(unwrapMessages(app as MessagesImport), areas), signInWords(signIn)) as MessagesImport;

export const loadMessages = createLoadMessages({
  en: portalMessages(appEn, enAreas, enSignin),
  ar: portalMessages(appAr, arAreas, arSignin),
});
