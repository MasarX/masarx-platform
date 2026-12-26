"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import dynamic from "next/dynamic";
import { useLocale, useTranslations } from "next-intl";
import type { UiCommandDefinition } from "@masarx/api";
import { Modal, ModalContent, ModalTitle, useToast } from "@masarx/ui/client";
import { ActionButton, Notice, Pulse } from "../../_kit";
import { usePortal, type Row } from "../../_kit/client";
import { ActionDialog, useRunAction } from "./action-dialog";
import { AssignDialog, canAssign } from "./assign-dialog";
import { runsHere, takesMany } from "./run-action";
import { useTransferStep } from "./use-transfer-step";
import { alwaysPossible, possibleCommands, record, type ResourceSpec } from "./resource-spec";

// Loads once a record is open or rows are selected; the list itself does not need it.
const ResourceBulkActions = dynamic(
  () => import("../../../../../packages/ui/src/resource-bulk-actions").then((mod) => mod.ResourceBulkActions),
  { loading: () => <Pulse className="h-11 w-28 md:h-[38px]" /> }
);

const CLAIM = "unassigned_exceptions.claim";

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

/** The next step comes first; ending or refusing something comes last. */
const ORDER = [
  ".complete", ".resolve_reassign", "transfers.dispatch", ".scan_departure", ".scan_arrival", ".reconcile_destination", ".scan_load", ".confirm_departure",
  ".publish", ".solve_sequence", ".accept_assignment", ".acknowledge_assignment",
];
const place = (key: string) => (ORDER.findIndex((end) => key.endsWith(end)) + 1 || ORDER.length + 1);

export function hasActions(spec: ResourceSpec) {
  return spec.commands.length > 0 || Boolean(spec.resource.download);
}

/** What can be done with these rows: the registry's own actions, each only when it can work and the person may use it. */
export function ResourceActions({ spec, rows, nameOf, testIdPrefix, lead = true, after }: { spec: ResourceSpec; rows: Row[]; nameOf: (row: Row) => string; testIdPrefix: string; lead?: boolean; after?: () => void }) {
  const t = useTranslations("portal.operations");
  const locale = useLocale();
  const { basePath, capabilities, can } = usePortal();
  const refresh = useRefresh();
  const [assigning, setAssigning] = React.useState(false);
  const [asking, setAsking] = React.useState<UiCommandDefinition | null>(null);
  const [claiming, setClaiming] = React.useState(false);
  const { toast } = useToast();
  const claimNow = useRunAction("unassigned_exceptions", spec.idKey, refresh);
  const unowned = rows.length > 0 && rows.every((row) => !row.assigned_to);
  const transfer = useTransferStep(spec.key, rows);
  const { own: possible, shared, claim } = React.useMemo(() => {
    const allowed = possibleCommands(spec.commands, rows).map((command) => wordCommand(command, t, locale));
    const mine = (command: UiCommandDefinition) => runsHere(command) && (!command.capability || can(command.capability));
    return {
      own: allowed.filter((command) => mine(command) && command.key !== CLAIM && (rows.length === 1 || takesMany(command))).sort((a, b) => place(a.key) - place(b.key)),
      shared: allowed.filter((command) => !runsHere(command)),
      claim: [spec.claim, ...spec.commands].filter((command) => command?.key === CLAIM && mine(command)).map((command) => wordCommand(command!, t, locale))[0],
    };
  }, [can, locale, rows, spec.claim, spec.commands, t]);
  const own = possible.filter(({ key }) =>
    !(key.endsWith("transfers.dispatch") && (transfer.waiting || (transfer.step && transfer.step !== "send"))) &&
    !(key.endsWith(".scan_departure") && (transfer.waiting || (transfer.step && transfer.step !== "leave")))
  );
  const taken = Boolean(rows[0]?.driver_user_id || record(record(rows[0]?.route_assignment).partner).partner_name);
  const assign = canAssign(spec.key, rows, can);
  const rest = shared.length > 0 || Boolean(spec.resource.download);
  const take = claim && unowned ? claim : null;
  if (!own.length && !rest && !assign && !take && !transfer.packed && transfer.step !== "soon") {
    // Ticked rows can be at different steps, and then nothing fits all of them.
    return rows.length > 1 ? <p className="text-ui-muted">{t("run.nothingForAll")}</p> : null;
  }
  const assignFirst = assign && spec.key === "routes" && !taken;
  const prefix = `${testIdPrefix}-bulk-actions`;
  const start = async (command: UiCommandDefinition) => {
    setClaiming(true);
    const answers = await claimNow(command, rows, {}, () => undefined);
    setClaiming(false);
    const wrong = answers.find((answer) => answer.outcome !== "done");
    if (wrong) toast({ tone: "error", title: wrong.error ?? t(`run.${wrong.outcome}`, { count: answers.filter((answer) => answer.outcome !== "done").length }) });
    after?.();
  };
  return (
    <div className="flex flex-wrap items-start gap-2">
      {assign ? (
        <ActionButton kind={lead && assignFirst ? "main" : "line"} icon="user" onClick={() => setAssigning(true)}>
          {t(spec.key === "route_stops" ? "assign.moveStops" : taken ? "assign.change" : "assign.driver")}
        </ActionButton>
      ) : null}
      {own.map((command, index) => (
        <ActionButton
          key={command.key}
          kind={lead && !index && !assignFirst && place(command.key) <= ORDER.length ? "main" : "line"}
          onClick={() => setAsking(command)}
          title={command.execution?.confirm?.description ?? undefined}
          data-action-key={command.key}
          data-testid={`${prefix}-action-${command.key}`}
        >
          {command.label}
        </ActionButton>
      ))}
      {transfer.step === "soon" ? <Notice role="status" icon="clock" className="w-full">{t("run.packedWait")}</Notice> : null}
      {transfer.packed ? <ActionButton kind={lead ? "main" : "line"} onClick={() => setAsking(transfer.packed)}>{transfer.packed.label}</ActionButton> : null}
      {take ? (
        <ActionButton kind={lead && !own.length ? "main" : "line"} busy={claiming} onClick={() => void start(take)} data-action-key={take.key} data-testid={`${testIdPrefix}-claim-bulk-actions-action-${take.key}`}>{take.label}</ActionButton>
      ) : null}
      {rest ? (
        <div className="contents [&_button[data-testid]]:min-h-[44px] [&_button[data-testid]]:border [&_button[data-testid]]:border-ui-border-strong md:[&_button[data-testid]]:min-h-[38px]">
          <ResourceBulkActions
            selectedIds={rows.map((row) => String(row[spec.idKey] ?? ""))}
            appKey="portal"
            appBasePath={basePath}
            downloadBasePath={`${basePath}/api/resource-download`}
            userCapabilities={capabilities}
            onSuccess={refresh}
            resourceKey={spec.key}
            resource={spec.resource}
            commands={shared}
            testIdPrefix={testIdPrefix}
          />
        </div>
      ) : null}
      {assigning ? <AssignDialog resourceKey={spec.key} rows={rows} onClose={() => setAssigning(false)} onDone={refresh} /> : null}
      {asking ? (
        <ActionDialog command={asking} resourceKey={asking.key === "tasks.complete" ? "tasks" : spec.key} idKey={asking.key === "tasks.complete" ? "id" : spec.idKey} rows={asking.key === "tasks.complete" ? [transfer.task!] : rows} nameOf={nameOf} testId={prefix} onDone={refresh} onClose={(ran) => {
          setAsking(null);
          if (ran) after?.();
        }} />
      ) : null}
    </div>
  );
}

/** Actions that fit any ticked row get their own button; the others are behind Actions, where only what fits is offered. */
export function useBulk(spec: ResourceSpec) {
  const t = useTranslations("portal.operations");
  const locale = useLocale();
  const { can } = usePortal();
  return React.useMemo(() => {
    const commands = [...spec.commands, ...(spec.claim ? [spec.claim] : [])];
    const isDirect = (command: UiCommandDefinition) => runsHere(command) && takesMany(command) && alwaysPossible(command.key);
    return {
      direct: commands.filter((command) => isDirect(command) && (!command.capability || can(command.capability))).map((command) => wordCommand(command, t, locale)),
      others: commands.some((command) => !isDirect(command)) || Boolean(spec.resource.download) || spec.key === "route_stops",
    };
  }, [can, locale, spec, t]);
}

/** Actions for the rows ticked in the list. */
export function BulkDialog({ spec, rows, command, nameOf, onClose }: { spec: ResourceSpec; rows: Row[]; command: UiCommandDefinition | null; nameOf: (row: Row) => string; onClose: () => void }) {
  const t = useTranslations("portal.operations");
  const refresh = useRefresh();
  if (command) {
    return (
      <ActionDialog
        command={command}
        resourceKey={command.key === CLAIM ? "unassigned_exceptions" : spec.key}
        idKey={spec.idKey}
        rows={rows}
        nameOf={nameOf}
        testId="portal-resource-table-bulk-actions"
        onClose={onClose}
        onDone={refresh}
      />
    );
  }
  return (
    <Modal open onOpenChange={(open: boolean) => (open ? undefined : onClose())}>
      <ModalContent aria-describedby={undefined} className="text-sm text-ui-ink">
        <ModalTitle>{t("actionsFor", { count: rows.length })}</ModalTitle>
        <div className="my-4"><ResourceActions spec={spec} rows={rows} nameOf={nameOf} testIdPrefix="portal-resource-table" after={onClose} /></div>
        <div className="flex justify-end"><ActionButton onClick={onClose}>{t("close")}</ActionButton></div>
      </ModalContent>
    </Modal>
  );
}
