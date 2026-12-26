import { notFound } from "next/navigation";
import { portalPage } from "../../../_kit/portal-page";
import { UUID } from "../../_parts/access";
import { PayoutPage } from "../../_parts/payout-page";

/** One payout statement, on a page that prints cleanly. */
export default portalPage<{ params: { id: string } }>(
  (_context, { params }) => {
    if (!UUID.test(params.id)) notFound();
    return <PayoutPage id={params.id} />;
  },
);
