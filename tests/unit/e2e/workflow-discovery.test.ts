import {
  findBindingsMissingActiveTemplates,
  type WorkflowBinding,
} from "../../e2e/utils/workflow-discovery";

test("reports enabled bindings whose named template is absent from the active templates", () => {
  const active: WorkflowBinding = {
    businessAction: "example_action",
    stage: "active",
    templateName: "active-template",
    scopeType: null,
    scopeId: null,
    enabled: true,
    metadata: null,
  };
  const inactive = {
    ...active,
    stage: "inactive",
    templateName: "inactive-template",
  };
  const disabled = {
    ...inactive,
    stage: "disabled",
    enabled: false,
  };
  const unnamed = { ...active, stage: "unnamed", templateName: null };

  expect(
    findBindingsMissingActiveTemplates([active, inactive, disabled, unnamed], [
      { name: "active-template" },
    ]),
  ).toEqual([inactive]);
});
