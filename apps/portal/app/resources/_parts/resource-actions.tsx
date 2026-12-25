"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import type { UiCommandDefinition } from "@masarx/api";
import { cn, Modal, ModalContent, ModalTitle } from "@masarx/ui/client";
import { ResourceBulkActions } from "../../../../../packages/ui/src/resource-bulk-actions";
import { ActionButton } from "../../_kit";
import { usePortal, type Row } from "../../_kit/client";
import { AssignDialog, canAssign } from "./assign-dialog";
import { possibleCommands, record, type ResourceSpec } from "./spec";

type Translate = ReturnType<typeof useTranslations>;

/** The registry writes its action texts in English for administrators; these are the Portal's words for the ones people use here. */
export function wordCommand(command: UiCommandDefinition, t: Translate, locale: string): UiCommandDefinition {
  const words = (path: string, fallback?: string | null) => (t.has(`commands.${command.key}.${path}`) ? t(`commands.${command.key}.${path}`) : fallback);
  const label = words("label", (locale.startsWith("ar") && command.label_ar) || command.label)!;
  const execution = command.execution;
  const confirm = execution?.confirm;
  const schema = execution?.input_schema;
  return {
    ...command,
    label,
    label_ar: null,
    description: words("text", null),
    execution: execution && {
      ...execution,
      // An action that asks something opens the same dialog, so it gets the same words.
      confirm: (confirm || schema) && {
        ...confirm,
        title: words("title", label),
        description: words("text", t("confirmAction")),
        confirm_label: label,
        cancel_label: t("cancel"),
      },
      input_schema: schema && {
        ...schema,
        title: words("title", label),
        description: words("text", null),
        fields: schema.fields?.map((field) => ({
          ...field,
          label: t.has(`inputs.${field.key}`) ? t(`inputs.${field.key}`) : field.label,
          placeholder: t.has(`placeholders.${field.key}`) ? t(`placeholders.${field.key}`) : null,
        })),
      },
    },
  };
}

/** Reads the list and an open record again after something changed. */
export function useRefresh() {
  const client = useQueryClient();
  const router = useRouter();
  return React.useCallback(async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey: ["portal-list"] }),
      client.invalidateQueries({ queryKey: ["portal-record"] }),
      client.invalidateQueries({ queryKey: ["portal-count"] }),
    ]);
    router.refresh();
  }, [client, router]);
}

/** Closing an exception is what its page is for, so that button is the yellow one. */
const MAIN =
  "[&_button[data-action-key$='.complete']]:bg-ui-action [&_button[data-action-key$='.complete']]:font-semibold [&_button[data-action-key$='.complete']]:text-ui-action-ink";

export function hasActions(spec: ResourceSpec) {
  return spec.commands.length > 0 || Boolean(spec.resource.download);
}

/** The registry's own actions for these rows: permission, confirmation, extra questions, print progress and result as before. */
export function ResourceActions({ spec, rows, testIdPrefix }: { spec: ResourceSpec; rows: Row[]; testIdPrefix: string }) {
  const t = useTranslations("portal.operations");
  const locale = useLocale();
  const { basePath, capabilities, can } = usePortal();
  const refresh = useRefresh();
  const [assigning, setAssigning] = React.useState(false);
  const commands = React.useMemo(() => possibleCommands(spec.commands, rows).map((command) => wordCommand(command, t, locale)), [locale, rows, spec.commands, t]);
  const claim = React.useMemo(() => (spec.claim ? [wordCommand(spec.claim, t, locale)] : []), [locale, spec.claim, t]);
  const ids = rows.map((row) => String(row[spec.idKey] ?? ""));
  const shared = {
    selectedIds: ids,
    appKey: "portal" as const,
    appBasePath: basePath,
    downloadBasePath: `${basePath}/api/resource-download`,
    userCapabilities: capabilities,
    onSuccess: refresh,
  };
  const unowned = claim.length > 0 && rows.length > 0 && rows.every((row) => !row.assigned_to);
  const taken = Boolean(rows[0]?.driver_user_id || record(record(rows[0]?.route_assignment).partner).partner_name);
  const assign = canAssign(spec.key, rows, can);
  const offered = commands.length > 0 || Boolean(spec.resource.download);
  if (!offered && !assign && !unowned) return null;
  return (
    <div className={cn("flex flex-wrap items-start gap-2 [&_button]:min-h-[44px] md:[&_button]:min-h-[36px]", MAIN, "[&_button[data-testid]]:border [&_button[data-testid]]:border-ui-border-strong")}>
      {assign ? (
        <ActionButton kind={spec.key === "routes" && !taken ? "main" : "line"} size="sm" icon="user" onClick={() => setAssigning(true)}>
          {t(spec.key === "route_stops" ? "assign.moveStops" : taken ? "assign.change" : "assign.driver")}
        </ActionButton>
      ) : null}
      {unowned ? <ResourceBulkActions {...shared} resourceKey="unassigned_exceptions" commands={claim} testIdPrefix={`${testIdPrefix}-claim`} /> : null}
      {offered ? (
        <ResourceBulkActions {...shared} resourceKey={spec.key} resource={spec.resource} commands={commands} testIdPrefix={testIdPrefix} />
      ) : null}
      {assigning ? <AssignDialog resourceKey={spec.key} rows={rows} onClose={() => setAssigning(false)} onDone={refresh} /> : null}
    </div>
  );
}

/** Actions for the rows ticked in the list. */
export function BulkDialog({ spec, rows, onClose }: { spec: ResourceSpec; rows: Row[]; onClose: () => void }) {
  const t = useTranslations("portal.operations");
  return (
    <Modal open onOpenChange={(open: boolean) => (open ? undefined : onClose())}>
      <ModalContent aria-describedby={undefined} className="text-sm text-ui-ink">
        <ModalTitle>{t("actionsFor", { count: rows.length })}</ModalTitle>
        <div className="my-4"><ResourceActions spec={spec} rows={rows} testIdPrefix="portal-resource-table" /></div>
        <div className="flex justify-end"><ActionButton onClick={onClose}>{t("close")}</ActionButton></div>
      </ModalContent>
    </Modal>
  );
}
