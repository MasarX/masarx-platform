import { portalPage } from "../../../_kit/portal-page";
import { resolveMappingArtifact } from "../../../../../shared/mapping-studio";
import { MappingStudio } from "./_parts/studio";

type PageProps = {
  searchParams: Record<string, string | string[] | undefined>;
};

const firstValue = (value: string | string[] | undefined) =>
  Array.isArray(value) ? value[0] : value;

export default portalPage<PageProps>((_context, { searchParams }) => (
  <MappingStudio
    artifact={resolveMappingArtifact(firstValue(searchParams.artifact))}
    context={{
      targetResourceKey: firstValue(searchParams.resource) ?? null,
      webhookSourceId: firstValue(searchParams.webhook_source_id) ?? null,
      operationTemplateId:
        firstValue(searchParams.operation_template_id) ?? null,
      apiRouteId: firstValue(searchParams.api_route_id) ?? null,
      pluginId: firstValue(searchParams.plugin_id) ?? null,
      workflowTemplateId: firstValue(searchParams.workflow_template_id) ?? null,
    }}
  />
));
