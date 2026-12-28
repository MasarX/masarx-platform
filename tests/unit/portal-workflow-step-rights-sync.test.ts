import * as fs from "node:fs";
import * as path from "node:path";
import {
  canUseWorkflowStep,
  WORKFLOW_STEP_RIGHTS,
  type WorkflowStepRight,
} from "../../apps/portal/app/workflows/_parts/step-rights";

function parseLatestSqlWorkflowStepRights(): Record<string, WorkflowStepRight> {
  const migrationsDir = path.resolve(__dirname, "../../supabase/migrations");
  const files = fs
    .readdirSync(migrationsDir)
    .filter((file) => file.endsWith(".sql"))
    .sort();

  let latestBody: string | null = null;
  for (const file of files) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
    const matches = [
      ...sql.matchAll(
        /CREATE(?:\s+OR\s+REPLACE)?\s+FUNCTION\s+public\.workflow_step_rights_v1\(\)[\s\S]*?VALUES([\s\S]*?);\s*\$\$/gi,
      ),
    ];
    if (matches.length > 0) {
      latestBody = matches[matches.length - 1]![1] ?? null;
    }
  }

  if (!latestBody) {
    throw new Error(
      "Could not locate public.workflow_step_rights_v1() in supabase/migrations",
    );
  }

  const parsed: Record<string, WorkflowStepRight> = {};
  const rowPattern =
    /\(\s*'([^']+)'\s*,\s*(NULL(?:::[a-z]+)?|'[^']+')\s*,\s*(TRUE|FALSE)\s*,\s*(TRUE|FALSE)\s*,\s*(NULL(?:::[a-z]+)?|'[^']+')\s*\)/gi;
  for (const match of latestBody.matchAll(rowPattern)) {
    const handlerKey = match[1]!;
    const rawPermission = match[2]!;
    const ownLevel = match[3]!.toUpperCase() === "TRUE";
    const permission = rawPermission.toUpperCase().startsWith("NULL")
      ? null
      : rawPermission.slice(1, -1);
    parsed[handlerKey] = { permission, ownLevel };
  }
  return parsed;
}

describe("Portal workflow step rights parity with workflow_step_rights_v1()", () => {
  test("WORKFLOW_STEP_RIGHTS matches the latest SQL migration exactly", () => {
    const sqlRights = parseLatestSqlWorkflowStepRights();
    expect(Object.keys(sqlRights).length).toBeGreaterThan(0);
    expect(WORKFLOW_STEP_RIGHTS).toEqual(sqlRights);
  });

  test("client and sender scopes only allow own_level handlers", () => {
    const allCaps = () => true;
    for (const scopeType of ["client", "sender"] as const) {
      expect(
        canUseWorkflowStep("barcode_generate", { scopeType, can: allCaps }),
      ).toBe(true);
      expect(
        canUseWorkflowStep("context_require", { scopeType, can: allCaps }),
      ).toBe(true);
      expect(
        canUseWorkflowStep("address_intake", { scopeType, can: allCaps }),
      ).toBe(false);
      expect(
        canUseWorkflowStep("shipment_create", { scopeType, can: allCaps }),
      ).toBe(false);
      expect(
        canUseWorkflowStep("unknown_custom_handler", {
          scopeType,
          can: allCaps,
        }),
      ).toBe(false);
    }
  });

  test("tenant scope enforces per-handler capabilities and defaults unknown handlers to system.write", () => {
    const can = (cap: string) => cap === "shipments.write";
    expect(
      canUseWorkflowStep("context_set_defaults", { scopeType: "tenant", can }),
    ).toBe(true);
    expect(
      canUseWorkflowStep("shipment_create", { scopeType: "tenant", can }),
    ).toBe(true);
    expect(
      canUseWorkflowStep("finance_transfer", { scopeType: "tenant", can }),
    ).toBe(false);
    expect(
      canUseWorkflowStep("unknown_custom_handler", {
        scopeType: "tenant",
        can,
      }),
    ).toBe(false);
    expect(
      canUseWorkflowStep("unknown_custom_handler", {
        scopeType: "tenant",
        can: (cap) => cap === "system.write",
      }),
    ).toBe(true);
  });

  test("platform scope allows all active handlers and empty keys are rejected", () => {
    const noCaps = () => false;
    expect(
      canUseWorkflowStep("finance_transfer", {
        scopeType: "platform",
        can: noCaps,
      }),
    ).toBe(true);
    expect(
      canUseWorkflowStep("unknown_custom_handler", {
        scopeType: "platform",
        can: noCaps,
      }),
    ).toBe(true);
    expect(canUseWorkflowStep("", { scopeType: "platform", can: noCaps })).toBe(
      false,
    );
  });
});
