"use client";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import {
  ActionLink,
  Chip,
  Facts,
  Notice,
  PageHead,
  Screen,
  type Tone,
} from "../../_kit";
import { Workbench } from "../../_kit/client";
import { useAccessWords } from "../../access/_parts/use-access-words";

export type ActionRow = {
  key: string;
  label: string;
  description: string;
  state: "allowed" | "noPermission" | "noRead" | "unknown" | "elsewhere";
  href: string;
  needs: string;
  category: string;
  workflow: string;
  step: string;
  reference: string;
};

const TONES: Record<ActionRow["state"], Tone> = {
  allowed: "success",
  noPermission: "neutral",
  noRead: "neutral",
  unknown: "warning",
  elsewhere: "neutral",
};

/** Every action the product knows, whether this person can start it here, and what it needs. */
export function ActionList({
  rows,
  failed,
  registryFailed,
}: {
  rows: ActionRow[];
  failed: string | boolean;
  registryFailed: boolean;
}) {
  const t = useTranslations("portal.settings.actionList");
  const words = useAccessWords();
  const router = useRouter();
  const status = (row: ActionRow) => ({
    label: t(`states.${row.state}`),
    tone: TONES[row.state],
  });
  return (
    <Screen data-testid="portal-commands-ready">
      <PageHead title={t("title")} />
      {registryFailed ? (
        <Notice
          tone="warning"
          role="status"
          data-testid="portal-commands-read-registry-degraded"
        >
          {t("partial")}
        </Notice>
      ) : null}
      {typeof failed === "string" ? (
        <Notice
          tone="danger"
          role="status"
          data-testid="portal-commands-degraded"
        >
          {failed}
        </Notice>
      ) : null}
      <Workbench<ActionRow>
        id="actions"
        label={t("title")}
        source={{
          rows,
          error: failed ? new Error("actions_unavailable") : undefined,
          onRetry: () => router.refresh(),
        }}
        rowId={(row) => row.key}
        title={(row) => row.label}
        status={status}
        sub={(row) => row.description}
        views={[
          {
            key: "mine",
            label: t("views.mine"),
            match: (row) => row.state === "allowed",
          },
          { key: "all", label: t("views.all") },
        ]}
        filters={[
          {
            key: "state",
            label: t("columns.state"),
            options: Object.keys(TONES).map((value) => ({
              value,
              label: t(`states.${value}`),
            })),
          },
        ]}
        columns={[
          {
            key: "label",
            label: t("columns.action"),
            sortable: true,
            width: "32%",
          },
          { key: "description", label: t("columns.does"), width: "42%" },
          {
            key: "state",
            label: t("columns.state"),
            sortable: true,
            cell: (row) => (
              <Chip tone={status(row).tone}>{status(row).label}</Chip>
            ),
          },
          { key: "key", label: t("columns.key"), mono: true, hidden: true },
          {
            key: "workflow",
            label: t("columns.workflow"),
            mono: true,
            hidden: true,
          },
        ]}
        panel={(row) => (
          <>
            {row.description ? <p>{row.description}</p> : null}
            {row.state === "allowed" ? (
              <ActionLink kind="main" href={row.href}>
                {t("open")}
              </ActionLink>
            ) : (
              <p className="text-ui-muted">{t(`why.${row.state}`)}</p>
            )}
            <Facts
              items={[
                {
                  label: t("columns.needs"),
                  value: row.needs ? words.permission(row.needs) : "",
                },
                { label: t("columns.key"), value: row.key, mono: true },
                {
                  label: t("columns.workflow"),
                  value: row.workflow,
                  mono: true,
                },
                { label: t("columns.step"), value: row.step, mono: true },
                {
                  label: t("columns.category"),
                  value: row.category,
                  mono: true,
                },
                {
                  label: t("columns.reference"),
                  value: row.reference,
                  mono: true,
                },
              ].filter((item) => item.value)}
            />
          </>
        )}
        empty={t("empty")}
        testId="portal-commands-table"
      />
    </Screen>
  );
}
