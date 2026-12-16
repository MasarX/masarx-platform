import { test, expect } from "@playwright/test";
import { loadDemoContext } from "./utils/demo-accounts";
import { expectSignedIn, signInWithPassword } from "./utils/auth";
import { getConsoleBaseUrl, getPortalBaseUrl } from "./utils/base-urls";
import { isStrictE2EEnv } from "./utils/env";
import { fetchUserContext } from "./utils/role-matrix";
import { hasCapability, resolveCapabilitySet } from "./utils/capabilities";
import { findCapabilityLabel } from "../../packages/config/src/capability-labels";
import messages from "../../packages/config/messages/en.json";
import { matchesResourceCategory } from "../../packages/ui/src/resource-actions-core";
import {
  fetchResourceSampleId,
  resolveResourceKeysForUser,
  usesOperatorTable,
} from "./utils/core-resource";
import {
  ensureBulkActionVisible,
  selectFirstTableRow,
} from "./utils/table-actions";

type AppConfig = {
  label: "console" | "portal";
  app: "console" | "portal";
  baseUrl: () => string;
  authTestId: string;
  scopeTypes: string[];
  tableTestIdPrefix: string;
  resourceTestIdPrefix: string;
};

const appConfigs: AppConfig[] = [
  {
    label: "console",
    app: "console",
    baseUrl: getConsoleBaseUrl,
    authTestId: "console-auth-required",
    scopeTypes: ["platform", "tenant"],
    tableTestIdPrefix: "console-resource-table",
    resourceTestIdPrefix: "console-resource",
  },
  {
    label: "portal",
    app: "portal",
    baseUrl: getPortalBaseUrl,
    authTestId: "portal-auth-required",
    scopeTypes: ["client", "sender"],
    tableTestIdPrefix: "portal-resource-table",
    resourceTestIdPrefix: "portal-resource",
  },
];

const demoContext = loadDemoContext();
const strict = isStrictE2EEnv();

function enforceDemoContext(scopeLabel: string, users: Array<{ email: string }>) {
  if (!demoContext.available) {
    if (strict) {
      throw new Error(`Demo accounts missing for ${scopeLabel}: ${demoContext.reason}`);
    }
    return;
  }
  if (users.length === 0 && strict) {
    throw new Error(`No demo users available for ${scopeLabel}.`);
  }
}

// Every bulk action the user sees but may not run, in registry order.
function resolveCapabilityDisabledActions(params: {
  resourceKeys: string[];
  readRegistry: import("./utils/role-matrix").ReadRegistry | null;
  commandRegistry: import("./utils/role-matrix").CommandDefinition[];
  capabilities?: string[] | null;
}) {
  const { resourceKeys, readRegistry, commandRegistry, capabilities } = params;
  const capSet = resolveCapabilitySet(capabilities);
  const allowed = new Set(resourceKeys);
  const targets: Array<{ resourceKey: string; actionKey: string; capability: string }> = [];
  const resources = Array.isArray(readRegistry?.resources)
    ? readRegistry?.resources
    : [];
  for (const resource of resources) {
    const key = resource?.key?.trim() ?? "";
    if (!key || !allowed.has(key)) continue;
    const download = (resource as { download?: { capability?: string | null } })
      .download;
    const downloadCapability = download?.capability?.trim() ?? "";
    if (downloadCapability && !hasCapability(capSet, downloadCapability)) {
      targets.push({
        resourceKey: key,
        actionKey: `${key}.download.labels`,
        capability: downloadCapability,
      });
    }
  }
  for (const command of commandRegistry) {
    const actionKey = command.key?.trim() ?? "";
    const resourceKey =
      resourceKeys.find((key) =>
        matchesResourceCategory(command.schema_category ?? null, key)
      ) ?? "";
    const capability = command.capability?.trim() ?? "";
    if (!actionKey || !resourceKey || !capability) continue;
    if (!allowed.has(resourceKey)) continue;
    if (hasCapability(capSet, capability)) continue;
    targets.push({ resourceKey, actionKey, capability });
  }
  return targets;
}

for (const config of appConfigs) {
  test.describe(`${config.label} bulk action capability disabled states`, () => {
    test.skip(
      !demoContext.available && !strict,
      demoContext.reason ?? "Demo accounts missing."
    );

    const scopedUsers = demoContext.users.filter((user) =>
      config.scopeTypes.includes(user.scope_type ?? "")
    );

    test.beforeAll(() => enforceDemoContext(config.label, scopedUsers));

    test(`${config.label} bulk actions show missing capability reason`, async ({
      page,
    }) => {
      test.setTimeout(600_000);
      let candidate:
        | {
            user: { email: string; scope_type?: string };
            context: Awaited<ReturnType<typeof fetchUserContext>>;
            target: { resourceKey: string; actionKey: string; capability: string };
          }
        | null = null;

      for (const user of scopedUsers) {
        const context = await fetchUserContext({
          app: config.app,
          email: user.email,
          password: demoContext.password ?? "",
        });
        const sections = Array.isArray(context.navigation.sections)
          ? context.navigation.sections
          : [];
        // Bulk actions live on the operator table, which Portal's customer lists do not render.
        const resourceKeys = resolveResourceKeysForUser({
          sections,
          readRegistry: context.readRegistry,
          commandRegistry: context.commandRegistry,
          capabilities: context.me?.capabilities ?? null,
        }).filter((resourceKey) => usesOperatorTable(config.app, resourceKey));
        if (resourceKeys.length === 0) continue;
        const targets = resolveCapabilityDisabledActions({
          resourceKeys,
          readRegistry: context.readRegistry,
          commandRegistry: context.commandRegistry,
          capabilities: context.me?.capabilities ?? null,
        });
        const sampledResources = new Map<string, boolean>();
        for (const target of targets) {
          if (!sampledResources.has(target.resourceKey)) {
            const idColumn = context.readRegistry?.resources?.find(
              (resource) => resource?.key === target.resourceKey,
            )?.id_column ?? null;
            const sample = await fetchResourceSampleId({
              resourceKey: target.resourceKey,
              idColumn,
              email: user.email,
              password: demoContext.password ?? "",
            });
            sampledResources.set(target.resourceKey, Boolean(sample.id));
          }
          if (!sampledResources.get(target.resourceKey)) continue;
          candidate = { user, context, target };
          break;
        }
        if (candidate) break;
      }

      if (!candidate) {
        if (strict) {
          throw new Error(`No capability-disabled bulk action found for ${config.label}.`);
        }
        test.skip(true, `No capability-disabled bulk action found for ${config.label}.`);
        return;
      }

      const { user, target } = candidate;
      await page.goto(config.baseUrl());
      const authGate = page.locator(`[data-testid="${config.authTestId}"]`);
      if (await authGate.isVisible()) {
        await signInWithPassword(page, user.email, demoContext.password || "");
      }
      await expectSignedIn(page, user.email, user.scope_type);

      await page.goto(`${config.baseUrl()}/resources/${target.resourceKey}`, {
        waitUntil: "domcontentloaded",
        timeout: 60_000,
      });
      const ready = page.locator(
        `[data-testid="${config.resourceTestIdPrefix}-ready"]`
      );
      await expect(
        page.locator(
          `[data-testid="${config.resourceTestIdPrefix}-ready"], [data-testid="${config.resourceTestIdPrefix}-error"], [data-testid="${config.authTestId}"]`
        )
      ).toBeVisible();
      await expect(ready).toBeVisible();
      expect(await selectFirstTableRow(page)).toBe(true);
      await expect(page.getByTestId(`${config.tableTestIdPrefix}-selection-bar`)).toBeVisible();
      const action = await ensureBulkActionVisible({
        page,
        actionKey: target.actionKey,
        testIdPrefix: config.tableTestIdPrefix,
      });
      if (!action) throw new Error(`Missing bulk action ${target.actionKey}.`);
      await expect(action).toBeDisabled();
      const permission = findCapabilityLabel(target.capability, "en");
      if (!permission) throw new Error(`Missing permission label for ${target.capability}.`);
      await expect(action).toHaveAttribute(
        "title",
        messages.ui.common.capabilityDeniedWithLabel.replace("{permission}", permission)
      );
    });
  });
}
