"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient, isRetriableNetworkError, isRetriableSupabaseError } from "@masarx/api";
import { formatUiError, useToast } from "@masarx/ui/client";
import { isTimeoutError, resolveUiRpcTimeoutMs, withTimeout } from "../../../../../packages/ui/src/promise-timeout";
import { useUnsavedChangesGuard } from "../../../../../packages/ui/src/use-unsaved-changes";
import { isStatementTimeoutUiError } from "../../../../../packages/ui/src/utils";
import { ActionButton, ActionLink, Card, Field, fieldClasses, PageHead, Screen } from "../../_kit";
import { usePortal } from "../../_kit/client";
import { ActionError, NotAllowed } from "./bits";
import { text, useWorkflows } from "./data";
import { useWorkflowNames } from "./names";

const PREFIX = "portal-workflow-template-create";
const timedOut = (error: unknown) => isTimeoutError(error) || isStatementTimeoutUiError(error);

export function TemplateCreate({ cloneId }: { cloneId: string }) {
  const t = useTranslations("portal.templates.create");
  const router = useRouter();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const names = useWorkflowNames();
  const { can, href, scopeType } = usePortal();
  const workflows = useWorkflows();
  const [name, setName] = React.useState("");
  const [description, setDescription] = React.useState("");
  const [picked, setPicked] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [missing, setMissing] = React.useState(false);
  const [problem, setProblem] = React.useState<string | null>(null);
  const rows = workflows.data ?? [];
  // A link to copy a workflow this person cannot read falls back to an empty start.
  const from = picked ?? (rows.some((row) => row.id === cloneId) ? cloneId : "");
  useUnsavedChangesGuard({ enabled: true, isSubmitting: busy, hasChanges: Boolean(name.trim() || description.trim()), warningMessage: t("unsaved") });
  if (!can("workflow_runs.write")) return <NotAllowed title={t("title")} testId={`${PREFIX}-blocked`} />;

  const create = async () => {
    if (!name.trim()) {
      setMissing(true);
      document.getElementById("workflow-name")?.focus();
      return;
    }
    setBusy(true);
    setProblem(null);
    const ui = createUiClient();
    const about = description.trim() || null;
    const send = () =>
      withTimeout(
        from
          ? // The older three-argument form leaves out each step's handler, so every copy with steps fails there.
            ui.rpc<{ workflow_template_id?: string | null }>("ui_create_workflow_template_v1", {
              p_args: { name: name.trim(), description: about, clone_from: from, ...(scopeType === "platform" ? { scope_type: "global" } : {}) },
            })
          : ui.createWorkflowTemplate({ name: name.trim(), description: about, cloneFrom: null }),
        resolveUiRpcTimeoutMs()
      );
    try {
      // One more try when the connection dropped. A name can be used once, so a second try cannot make a second workflow.
      const result = await send().catch(async (error: unknown) => {
        if (!timedOut(error) && !isRetriableSupabaseError(error) && !isRetriableNetworkError(error)) throw error;
        await new Promise((resolve) => setTimeout(resolve, 800));
        return send();
      });
      const id = result?.workflow_template_id?.trim();
      if (!id) throw new Error(t("failed"));
      void queryClient.invalidateQueries({ queryKey: ["resource"] });
      toast({ tone: "success", title: t("done") });
      setName("");
      setDescription("");
      router.push(href(`/workflows/templates/${encodeURIComponent(id)}`));
    } catch (error) {
      setProblem(timedOut(error) ? t("timeout") : formatUiError(error, t("failed")));
      setBusy(false);
    }
  };

  return (
    <Screen narrow data-testid={`${PREFIX}-ready`}>
      <PageHead back={{ href: href("/workflows/templates"), label: t("back") }} title={t("title")} />
      <Card>
        <form
          noValidate
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void create();
          }}
        >
          <Field label={t("name")} htmlFor="workflow-name" error={missing ? t("nameMissing") : undefined}>
            <input
              className={fieldClasses}
              value={name}
              autoComplete="off"
              required
              disabled={busy}
              onChange={(event) => {
                setName(event.target.value);
                setMissing(false);
              }}
              data-testid={`${PREFIX}-name`}
            />
          </Field>
          <Field label={t("start")} htmlFor="workflow-clone" hint={workflows.error ? t("listFailed") : t("startHint")}>
            <select className={fieldClasses} value={from} disabled={busy || !rows.length} onChange={(event) => setPicked(event.target.value)} data-testid={`${PREFIX}-clone`}>
              <option value="">{t("empty")}</option>
              {rows.map((row) => (
                <option key={text(row.id)} value={text(row.id)}>{names.workflow(row.name)}</option>
              ))}
            </select>
          </Field>
          <Field label={t("description")} optional={t("optional")} htmlFor="workflow-description">
            <textarea rows={3} className={`${fieldClasses} py-2`} value={description} disabled={busy} onChange={(event) => setDescription(event.target.value)} data-testid={`${PREFIX}-description`} />
          </Field>
          {problem ? <ActionError>{problem}</ActionError> : null}
          <div className="flex flex-wrap justify-end gap-2">
            <ActionLink kind="line" href={href("/workflows/templates")}>{t("cancel")}</ActionLink>
            <ActionButton kind="main" type="submit" busy={busy} data-testid={`${PREFIX}-submit`}>{t("submit")}</ActionButton>
          </div>
        </form>
      </Card>
    </Screen>
  );
}
