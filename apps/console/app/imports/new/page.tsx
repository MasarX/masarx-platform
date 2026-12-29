import { withConsoleConfig } from "../../app-context";

import { ResourceImportPage } from "./import-page";

type PageProps = {
  searchParams: Record<string, string | string[] | undefined>;
};

const firstValue = (value: string | string[] | undefined) => Array.isArray(value) ? value[0] : value;

export default withConsoleConfig<PageProps>(({ appBasePath }, { searchParams }) => (
  <ResourceImportPage
    appBasePath={appBasePath}
    initialResourceKey={firstValue(searchParams.resource) ?? null}
    initialReturnTo={firstValue(searchParams.return_to) ?? null}
    initialProfileName={firstValue(searchParams.profile) ?? null}
    initialSheetName={firstValue(searchParams.sheet) ?? null}
    testIdPrefix="console-resource-import"
  />
));
