"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import { useToast } from "@masarx/ui/client";
import { ActionLink, Chip, PageHead, Screen } from "../../_kit";
import { useFormat, usePortal, Workbench, type Row } from "../../_kit/client";
import { NotAllowed } from "./bits";
import { text, useRelated } from "./data";
import { DecisionDialog, isDecided, OPEN_REVIEWS, Person, ReviewDecision, ReviewFacts, useReviewWords, type Outcome } from "./review-parts";

const TYPES = ["geocoding", "geocoding_auto_learn", "dispatch_reattempt_approval", "zone_override_approval", "settings_approval"];

/** One Reviews screen. `/workflows/tasks` opens it on the person's own reviews. */
export function ReviewList({ userId, mineFirst }: { userId: string | null; mineFirst?: boolean }) {
  const t = useTranslations("portal.reviews");
  const words = useReviewWords();
  const format = useFormat();
  const { can, href } = usePortal();
  const { toast } = useToast();
  const [decision, setDecision] = React.useState<{ outcome: Outcome; tasks: Row[] } | null>(null);
  const prefix = mineFirst ? "portal-manual-review-tasks" : "portal-manual-review-queue";
  if (!can("manual_review.read")) return <NotAllowed title={t("title")} testId={`${prefix}-blocked`} />;

  const waiting = { key: "waiting", label: t("views.waiting"), filters: { status: OPEN_REVIEWS } };
  const mine = userId ? [{ key: "mine", label: t("views.mine"), filters: { status: OPEN_REVIEWS, assigned_to: userId } }] : [];
  const decideMany = (outcome: Outcome) => (rows: Row[]) => {
    const tasks = rows.filter((row) => !isDecided(row));
    if (tasks.length) setDecision({ outcome, tasks });
    else toast({ tone: "neutral", title: t("decide.already") });
  };

  return (
    <Screen data-testid={`${prefix}-ready`}>
      <PageHead title={t("title")} />
      <Workbench
        key={prefix}
        id={mineFirst ? "my-reviews" : "reviews"}
        label={t("title")}
        source={{ resource: "manual_review_tasks", sort: { key: "created_at", direction: "desc" } }}
        rowId={(row) => text(row.id)}
        title={(row) => words.type(row.task_type)}
        status={(row) => words.state(row)}
        sub={(row) => words.reason(row.reason)}
        subEnd={(row) => format.day(row.created_at)}
        alert={(row) => !isDecided(row) && Boolean(row.sla_due_at) && new Date(text(row.sla_due_at)) < new Date()}
        views={[
          ...(mineFirst ? [...mine, waiting] : [waiting, ...mine]),
          { key: "decided", label: t("views.decided"), filters: { status: "resolved" } },
          { key: "all", label: t("views.all") },
        ]}
        filters={[
          { key: "task_type", label: t("columns.type"), options: TYPES.map((value) => ({ value, label: words.type(value) })) },
          {
            key: "resolution_outcome",
            label: t("columns.decision"),
            options: ["approved", "rejected"].map((value) => ({ value, label: t(`states.${value}`) })),
          },
        ]}
        groups={["task_type", "status"]}
        columns={[
          { key: "task_type", label: t("columns.type"), sortable: true, value: (row) => words.type(row.task_type) },
          { key: "reason", label: t("columns.why"), width: "18rem", value: (row) => words.reason(row.reason) },
          { key: "shipment_id", label: t("columns.shipment"), cell: (row) => <Shipment task={row} /> },
          {
            key: "status",
            label: t("columns.status"),
            sortable: true,
            value: (row) => words.state(row).label,
            cell: (row) => <StateChip task={row} />,
          },
          { key: "assigned_to", label: t("columns.owner"), cell: (row) => <Person id={row.assigned_to} userId={userId} none={t("nobody")} /> },
          { key: "created_at", label: t("columns.since"), sortable: true, value: (row) => format.dateTime(row.created_at), cell: (row) => <span className="whitespace-nowrap">{format.dateTime(row.created_at)}</span> },
          { key: "sla_due_at", label: t("columns.due"), sortable: true, hidden: true, value: (row) => format.dateTime(row.sla_due_at) },
          { key: "resolved_at", label: t("columns.decidedAt"), sortable: true, hidden: true, value: (row) => format.dateTime(row.resolved_at) },
        ]}
        href={(row) => href(`/workflows/queue/${encodeURIComponent(text(row.id))}`)}
        panel={(row) => (
          <>
            <ReviewDecision task={row} testIdPrefix={prefix} onDecide={(outcome) => setDecision({ outcome, tasks: [row] })} />
            <ReviewFacts task={row} userId={userId} />
            <ActionLink kind="line" href={href(`/workflows/queue/${encodeURIComponent(text(row.id))}`)}>{t("open")}</ActionLink>
          </>
        )}
        bulk={
          can("manual_review.resolve")
            ? [
                { label: t("decide.approved"), icon: "check", run: decideMany("approved") },
                { label: t("decide.rejected"), icon: "x", run: decideMany("rejected") },
              ]
            : []
        }
        empty={t("empty")}
        testId={`${prefix}-table`}
      />
      <DecisionDialog tasks={decision?.tasks ?? []} outcome={decision?.outcome ?? null} onClose={() => setDecision(null)} testIdPrefix={prefix} />
    </Screen>
  );
}

function StateChip({ task }: { task: Row }) {
  const { label, tone } = useReviewWords().state(task);
  return <Chip tone={tone}>{label}</Chip>;
}

function Shipment({ task }: { task: Row }) {
  const { can } = usePortal();
  const id = text(task.shipment_id) || (task.resource_type === "shipment" ? text(task.resource_id) : "");
  const shipment = useRelated("shipment_directory", can("shipments.read") ? id : null);
  return <span className="font-mono text-[13px]">{text(shipment?.tracking_number)}</span>;
}
