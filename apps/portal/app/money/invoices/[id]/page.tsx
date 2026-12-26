import { notFound } from "next/navigation";
import { portalPage } from "../../../_kit/portal-page";
import { UUID } from "../../_parts/access";
import { InvoicePage } from "../../_parts/invoice-page";

/** One invoice, on a page that prints cleanly. */
export default portalPage<{ params: { id: string } }>(
  (_context, { params }) => {
    if (!UUID.test(params.id)) notFound();
    return <InvoicePage id={params.id} />;
  },
);
