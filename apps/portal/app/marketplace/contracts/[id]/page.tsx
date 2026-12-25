import { portalPage } from "../../../_kit/portal-page";
import { ContractDetail } from "../_parts/contract-detail";

type PageProps = {
  params: { id: string };
};

export default portalPage<PageProps>((_context, { params }) => <ContractDetail contractId={params.id} />);
