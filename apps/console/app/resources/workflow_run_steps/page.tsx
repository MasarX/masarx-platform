import { ResourcePage } from "../../_components/resource-page";
import { withConsoleConfig } from "../../app-context";

type PageProps = {
  searchParams: Record<string, string | string[] | undefined>;
};

// Keep the registry-declared workflow_run_steps resource on an explicit route.
// This mirrors the generic resource contract while avoiding a missing route in
// the legacy Console build when the shared menu opens this resource directly.
export default withConsoleConfig<PageProps>(
  ({ appKey, appBasePath }, { searchParams }) => (
    <ResourcePage
      appKey={appKey}
      resourceKey="workflow_run_steps"
      searchParams={searchParams}
      appBasePath={appBasePath}
      testIdPrefix="console-resource"
    />
  ),
);
