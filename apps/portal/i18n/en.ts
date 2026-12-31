/** The Portal's English text. One file per language, so the browser loads only the one in use. */
import * as app from "../messages/en.json";
import * as kitArea from "../messages/areas/en/kit.json";
import * as frameArea from "../messages/areas/en/frame.json";
import * as homeArea from "../messages/areas/en/home.json";
import * as shipmentsArea from "../messages/areas/en/shipments.json";
import * as shipmentArea from "../messages/areas/en/shipment.json";
import * as createArea from "../messages/areas/en/shipment-create.json";
import * as importArea from "../messages/areas/en/import.json";
import * as labelsArea from "../messages/areas/en/labels.json";
import * as supportArea from "../messages/areas/en/support.json";
import * as trackArea from "../messages/areas/en/track.json";
import * as signinArea from "../messages/areas/en/signin.json";
import * as marketplaceArea from "../messages/areas/en/marketplace.json";
import * as providerArea from "../messages/areas/en/provider.json";
import * as contractsArea from "../messages/areas/en/contracts.json";
import * as operationsArea from "../messages/areas/en/operations.json";
import * as changesArea from "../messages/areas/en/changes.json";
import * as pickupsArea from "../messages/areas/en/pickups.json";
import * as transfersArea from "../messages/areas/en/transfers.json";
import * as reviewsArea from "../messages/areas/en/reviews.json";
import * as templatesArea from "../messages/areas/en/templates.json";
import * as runsArea from "../messages/areas/en/runs.json";
import * as settingsArea from "../messages/areas/en/settings.json";
import * as mappingArea from "../messages/areas/en/mapping.json";
import * as designerArea from "../messages/areas/en/designer.json";
import * as traceArea from "../messages/areas/en/trace.json";
import * as releasesArea from "../messages/areas/en/releases.json";
import * as requestsArea from "../messages/areas/en/requests.json";
import * as cashArea from "../messages/areas/en/cash.json";
import * as moneyArea from "../messages/areas/en/money.json";
import * as accountArea from "../messages/areas/en/account.json";
import * as timeArea from "../messages/areas/en/personal-time.json";
import developerShared from "../../shared/i18n/developer-en.json";
import developerArea from "../messages/areas/en/developer.json";
import { portalMessages } from "./compose";

export const messages = portalMessages("en", app, {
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
