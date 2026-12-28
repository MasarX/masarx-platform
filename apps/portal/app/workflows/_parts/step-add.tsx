"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { formatUiError } from "@masarx/ui/client";
import { listAllResources } from "../../../../../packages/ui/src/resource-list-utils";
import { ActionButton, Field, fieldClasses, Notice } from "../../_kit";
import { usePortal } from "../../_kit/client";
import { ActionError, Dialog, Loading } from "./bits";
import { text } from "./data";
import { useWorkflowNames } from "./names";
import { canUseWorkflowStep } from "./step-rights";

/** Everything a step can do. */
export function useActions() {
  return useQuery({
    queryKey: ["portal-operations"],
    staleTime: 5 * 60_000,
    queryFn: async () => (await listAllResources(createUiClient(), "operation_handlers", { is_active: true }, 200, { key: "handler_key", direction: "asc" })).items ?? [],
  });
}

export function AddStep({ templateId, ids, at, onClose, onAdded }: {
  templateId: string;
  ids: string[];
  /** Where the step goes. Null adds it at the end. */
  at: number | null;
  onClose: () => void;
  onAdded: (id: string) => Promise<void>;
}) {
  const t = useTranslations("portal.templates.steps");
  const locale = useLocale();
  const names = useWorkflowNames();
  const { scopeType, can } = usePortal();
  const [q, setQ] = React.useState("");
  const [busy, setBusy] = React.useState<string | null>(null);
  const [problem, setProblem] = React.useState<string | null>(null);
  const library = useActions();
  const rows = [...new Map((library.data ?? []).map((row) => [text(row.handler_key), row])).entries()]
    .filter(([key]) => canUseWorkflowStep(key, { scopeType, can }))
    .map(([key, row]) => ({ key, label: names.step(key), about: text(row.ui_label) }))
    .filter((row) => row.key && `${row.key} ${row.label} ${row.about}`.toLocaleLowerCase().includes(q.trim().toLocaleLowerCase()))
    .sort((a, b) => a.label.localeCompare(b.label, locale));

  const add = async (key: string) => {
    setBusy(key);
    setProblem(null);
    try {
      const result = await createUiClient().createWorkflowTemplateStep({
        workflowTemplateId: templateId,
        step: { operation_name: key, handler_key: key, transition_condition: "success", enabled: true, manual_action_required: false },
      });
      const id = result?.workflow_template_step_id?.trim();
      if (!id) throw new Error(t("addFailed"));
      // The server adds at the end. If moving it fails the step is still there, so the list says where it is.
      if (at !== null && at < ids.length) await createUiClient().reorderResource({ resource: "workflow_template_steps", ids: [...ids.slice(0, at), id, ...ids.slice(at)] }).catch(() => undefined);
      await onAdded(id);
    } catch (error) {
      setProblem(formatUiError(error, t("addFailed")));
      setBusy(null);
    }
  };

  return (
    <Dialog open onClose={onClose} busy={busy !== null} title={t("add")} testId={"portal-workflow-template-studio-steps-list-add-dialog"}>
      {at === null ? <p className="text-ui-subtle">{t("addHint")}</p> : null}
      <Field label={t("find")} htmlFor="find-step">
        <input type="search" autoFocus className={fieldClasses} value={q} onChange={(event) => setQ(event.target.value)} />
      </Field>
      {problem ? <ActionError>{problem}</ActionError> : null}
      {library.isPending ? (
        <Loading />
      ) : library.error ? (
        <Notice tone="danger" role="alert" actions={<ActionButton size="sm" onClick={() => void library.refetch()}>{t("retry")}</ActionButton>}>
          {formatUiError(library.error, t("libraryFailed"))}
        </Notice>
      ) : rows.length ? (
        <ul className="max-h-72 divide-y divide-ui-border/70 overflow-y-auto rounded-xl border border-ui-border">
          {rows.map((row) => (
            <li key={row.key}>
              <button
                type="button"
                disabled={busy !== null}
                aria-busy={busy === row.key || undefined}
                onClick={() => void add(row.key)}
                className="block min-h-[44px] w-full px-3 py-2 text-start hover:bg-ui-highlight focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ui-accent disabled:opacity-60"
              >
                <span className="block font-medium">{row.label}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p role="status">{t("noSuchStep")}</p>
      )}
    </Dialog>
  );
}
