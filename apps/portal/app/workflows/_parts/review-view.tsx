"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { Card, Chip, Facts, PageHead, Screen, Technical } from "../../_kit";
import { usePortal } from "../../_kit/client";
import { Failed, Loading, NotAllowed } from "./bits";
import { text } from "./data";
import { DecisionDialog, ReviewDecision, ReviewFacts, useReviewWords, type Outcome } from "./review-parts";

const PREFIX = "portal-manual-review-queue";

export function ReviewView({ taskId, userId }: { taskId: string; userId: string | null }) {
  const t = useTranslations("portal.reviews");
  const kit = useTranslations("portal.kit.page");
  const words = useReviewWords();
  const { can, href } = usePortal();
  const [outcome, setOutcome] = React.useState<Outcome | null>(null);
  const allowed = can("manual_review.read");
  const { data: task, error, isPending, refetch } = useQuery({
    queryKey: ["portal-review", taskId],
    enabled: allowed,
    queryFn: async () => (await createUiClient().getResource("manual_review_tasks", taskId)) ?? null,
  });
  if (!allowed) return <NotAllowed title={t("title")} testId={`${PREFIX}-blocked`} />;

  const state = task ? words.state(task) : null;
  return (
    <Screen narrow data-testid={`${PREFIX}-${error ? "error" : "ready"}`}>
      <PageHead
        back={{ href: href("/workflows/queue"), label: t("back") }}
        title={task ? words.type(task.task_type) : t("title")}
        status={state ? <Chip tone={state.tone}>{state.label}</Chip> : null}
      />
      {task ? (
        <>
          <Card>
            <div className="flex flex-col gap-3">
              <ReviewDecision task={task} testIdPrefix={PREFIX} onDecide={setOutcome} />
              <ReviewFacts task={task} userId={userId} />
            </div>
          </Card>
          <Technical label={kit("technical")}>
            <Facts items={[{ label: t("fields.id"), value: taskId, mono: true }, { label: t("fields.record"), value: text(task.resource_id), mono: true }].filter((item) => item.value)} />
          </Technical>
          <DecisionDialog tasks={outcome ? [task] : []} outcome={outcome} onClose={() => setOutcome(null)} testIdPrefix={PREFIX} />
        </>
      ) : (
        <Card>
          {isPending ? <Loading /> : <Failed error={error} message={t("notFound")} onRetry={() => void refetch()} />}
        </Card>
      )}
    </Screen>
  );
}
