import { portalPage } from "../_kit/portal-page";
import { loadBilling } from "./overview";
import { BillingScreen } from "./recovery";

export default portalPage(async (context) => <BillingScreen view={await loadBilling(context)} />);
