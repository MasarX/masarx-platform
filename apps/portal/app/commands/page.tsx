import type { UiReadRegistry } from "@masarx/api";
import { createUiServerClient } from "@masarx/api/server";
import { hasCapability, resolveCapabilitySet } from "@masarx/ui";
import { fetchCommandRegistry } from "../../../../packages/ui/src/command-registry";
import {
  formatCommandBackendReference,
  resolveCommandHref,
  resolveCommandReadState,
} from "../../../../packages/ui/src/command-utils";
import { formatUiError } from "../../../../packages/ui/src/utils";
import { portalPage } from "../_kit/portal-page";
import { ActionList, type ActionRow } from "./_parts/action-list";

export default portalPage(async ({ me, appBasePath, locale }) => {
  const ui = createUiServerClient();
  let registry: UiReadRegistry | null = null;
  let registryFailed = false;
  const [commands] = await Promise.all([
    fetchCommandRegistry(ui),
    ui.readRegistry().then(
      (value) => {
        registry = value;
      },
      () => {
        registryFailed = true;
      },
    ),
  ]);
  const capabilities = resolveCapabilitySet(me?.capabilities ?? []);
  const arabic = locale.startsWith("ar");
  const rows: ActionRow[] = commands.commands
    .map((command): ActionRow => {
      const href = resolveCommandHref(command, appBasePath, "portal");
      const read = resolveCommandReadState(command, registry, capabilities);
      return {
        key: command.key,
        label:
          (arabic && command.label_ar?.trim()) ||
          command.label?.trim() ||
          command.key,
        // An English sentence helps nobody reading Arabic; the name and what it needs still show.
        description:
          (arabic ? command.description_ar : command.description)?.trim() || "",
        state: !hasCapability(capabilities, command.capability)
          ? "noPermission"
          : read === "unavailable"
            ? "unknown"
            : read !== "allowed"
              ? "noRead"
              : href
                ? "allowed"
                : "elsewhere",
        href: href ?? "",
        needs: command.capability ?? "",
        category: command.schema_category ?? "",
        workflow: command.workflow_key ?? "",
        step: [command.binding_key, command.stage_key]
          .filter(Boolean)
          .join("/"),
        reference: formatCommandBackendReference(command) ?? "",
      };
    })
    .sort((a, b) => a.label.localeCompare(b.label, locale));
  return (
    <ActionList
      rows={rows}
      failed={
        commands.error || !me
          ? formatUiError(commands.error, " ").trim() || true
          : false
      }
      registryFailed={registryFailed}
    />
  );
});
