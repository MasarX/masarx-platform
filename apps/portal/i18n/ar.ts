/** The Portal's Arabic text. One file per language, so the browser loads only the one in use. */
import * as app from "../messages/ar.json";
import * as kitArea from "../messages/areas/ar/kit.json";
import * as frameArea from "../messages/areas/ar/frame.json";
import * as homeArea from "../messages/areas/ar/home.json";
import * as shipmentsArea from "../messages/areas/ar/shipments.json";
import * as shipmentArea from "../messages/areas/ar/shipment.json";
import * as createArea from "../messages/areas/ar/shipment-create.json";
import * as importArea from "../messages/areas/ar/import.json";
import * as labelsArea from "../messages/areas/ar/labels.json";
import * as supportArea from "../messages/areas/ar/support.json";
import * as trackArea from "../messages/areas/ar/track.json";
import * as signinArea from "../messages/areas/ar/signin.json";
import * as marketplaceArea from "../messages/areas/ar/marketplace.json";
import * as providerArea from "../messages/areas/ar/provider.json";
import * as contractsArea from "../messages/areas/ar/contracts.json";
import * as operationsArea from "../messages/areas/ar/operations.json";
import * as changesArea from "../messages/areas/ar/changes.json";
import * as pickupsArea from "../messages/areas/ar/pickups.json";
import * as transfersArea from "../messages/areas/ar/transfers.json";
import * as reviewsArea from "../messages/areas/ar/reviews.json";
import * as templatesArea from "../messages/areas/ar/templates.json";
import * as runsArea from "../messages/areas/ar/runs.json";
import * as settingsArea from "../messages/areas/ar/settings.json";
import * as mappingArea from "../messages/areas/ar/mapping.json";
import * as designerArea from "../messages/areas/ar/designer.json";
import * as traceArea from "../messages/areas/ar/trace.json";
import * as releasesArea from "../messages/areas/ar/releases.json";
import * as requestsArea from "../messages/areas/ar/requests.json";
import * as cashArea from "../messages/areas/ar/cash.json";
import * as moneyArea from "../messages/areas/ar/money.json";
import * as accountArea from "../messages/areas/ar/account.json";
import * as timeArea from "../messages/areas/ar/personal-time.json";
import developerShared from "../../shared/i18n/developer-ar.json";
import developerArea from "../messages/areas/ar/developer.json";
import { portalMessages } from "./compose";

export const messages = portalMessages("ar", app, {
  kit: kitArea,
  frame: frameArea,
  home: homeArea,
  shipments: shipmentsArea,
  shipment: shipmentArea,
  create: createArea,
  import: importArea,
  labels: labelsArea,
  support: supportArea,
  track: trackArea,
  signin: signinArea,
  marketplace: marketplaceArea,
  provider: providerArea,
  contracts: contractsArea,
  operations: operationsArea,
  changes: changesArea,
  pickups: pickupsArea,
  transfers: transfersArea,
  reviews: reviewsArea,
  templates: templatesArea,
  runs: runsArea,
  settings: settingsArea,
  mapping: mappingArea,
  designer: designerArea,
  trace: traceArea,
  releases: releasesArea,
  requests: requestsArea,
  cash: cashArea,
  money: moneyArea,
  account: accountArea,
  time: timeArea,
  developer: { ...developerShared, ...developerArea, cards: { ...developerShared.cards, logs: developerArea.logs } },
});
