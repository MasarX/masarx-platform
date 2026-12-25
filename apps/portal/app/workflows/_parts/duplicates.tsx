"use client";

import * as React from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { Blank, Card, Chip, fieldClasses, Icon, Screen, ActionButton } from "../../_kit";
import { useFormat, usePortal } from "../../_kit/client";
import { Failed, linkClasses, Loading, NotAllowed, WorkflowSections } from "./bits";
import { text, useWorkflows, type Rec } from "./data";
import { useWorkflowNames } from "./names";
import { useTemplateWords } from "./template-list";

const PREFIX = "portal-workflow-overlaps";

/** Workflows whose steps are exactly the same, largest group first. */
export function groupSameSteps(rows: Rec[]): Rec[][] {
  const groups = new Map<string, Rec[]>();
  for (const row of rows) {
    const checksum = text(row.steps_checksum);
    if (checksum) groups.set(checksum, [...(groups.get(checksum) ?? []), row]);
  }
  return [...groups.values()].filter((group) => group.length > 1).sort((a, b) => b.length - a.length);
}

export function DuplicateList({ q: initial }: { q: string }) {
  const t = useTranslations("portal.templates.duplicates");
  const names = useWorkflowNames();
  const { can } = usePortal();
  const workflows = useWorkflows();
  const [q, setQ] = React.useState(initial);
  if (!can("workflow_runs.read")) return <NotAllowed title={t("title")} testId={`${PREFIX}-blocked`} />;

  const all = groupSameSteps(workflows.data ?? []);
  const needle = q.trim().toLocaleLowerCase();
  const groups = needle
    ? all.filter((group) =>
        group.some((row) => [names.workflow(row.name), text(row.name), text(row.steps_checksum)].some((value) => value.toLocaleLowerCase().includes(needle)))
      )
    : all;

  return (
    <Screen data-testid={`${PREFIX}-${workflows.error ? "error" : "ready"}`}>
      <WorkflowSections current="duplicates" />
      {workflows.error ? (
        <Card><Failed error={workflows.error} message={t("failed")} onRetry={() => void workflows.refetch()} /></Card>
      ) : workflows.isPending ? (
        <Card><Loading /></Card>
      ) : all.length ? (
        <Card>
          <div className="flex flex-wrap items-center gap-3">
            <input
              type="search"
              className={`${fieldClasses} md:max-w-sm`}
              value={q}
              placeholder={t("search")}
              aria-label={t("search")}
              onChange={(event) => setQ(event.target.value)}
            />
            <p role="status" className="text-ui-subtle md:ms-auto">{t("count", { count: groups.length })}</p>
          </div>
          {groups.length ? (
            <div className="mt-2 divide-y divide-ui-border/70">
              {groups.map((group) => (
                <details key={text(group[0]!.steps_checksum)} className="group" open={needle ? true : undefined}>
                  <summary className="flex min-h-[52px] cursor-pointer list-none items-center gap-3 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent">
                    <Icon name="chevronDown" className="shrink-0 text-ui-subtle transition-transform group-open:rotate-180" />
                    <span className="min-w-0 flex-1 break-words font-medium"><bdi>{names.workflow(group[0]!.name)}</bdi></span>
                    <span className="text-[13px] text-ui-subtle">{t("same", { count: group.length })}</span>
                  </summary>
                  <div className="pb-2 ps-7"><WorkflowLinks rows={group} /></div>
                </details>
              ))}
            </div>
          ) : (
            <Blank action={<ActionButton onClick={() => setQ("")}>{t("showAll")}</ActionButton>}>{t("noMatch")}</Blank>
          )}
        </Card>
      ) : (
        <Card><Blank>{t("none")}</Blank></Card>
      )}
    </Screen>
  );
}

export function WorkflowLinks({ rows }: { rows: Rec[] }) {
  const names = useWorkflowNames();
  const words = useTemplateWords();
  const format = useFormat();
  const { href } = usePortal();
  return (
    <ul className="divide-y divide-ui-border/70">
      {rows.map((row) => {
        const status = words.status(row.status);
        return (
          <li key={text(row.id)} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
            <Link className={`${linkClasses} inline-flex min-h-[44px] min-w-0 flex-1 basis-48 items-center md:min-h-[28px]`} href={href(`/workflows/templates/${encodeURIComponent(text(row.id))}`)}>
              <bdi className="break-words">{names.workflow(row.name)}</bdi>
            </Link>
            <span className="text-ui-subtle">{[words.owner(row.scope_type), format.date(row.updated_at)].filter(Boolean).join(" · ")}</span>
            <Chip tone={status.tone}>{status.label}</Chip>
          </li>
        );
      })}
    </ul>
  );
}
