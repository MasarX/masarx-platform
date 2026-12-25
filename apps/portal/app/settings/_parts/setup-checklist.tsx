"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { formatReferenceValue } from "../../../../../packages/ui/src/resource-utils";
import {
  ActionButton,
  ActionLink,
  Card,
  Chip,
  Facts,
  Icon,
  Notice,
  PageHead,
  Screen,
  Technical,
  type IconName,
} from "../../_kit";
import { useFormat, usePortal } from "../../_kit/client";
import { useAccessWords } from "../../access/_parts/use-access-words";
import type { Setup, SetupItem } from "./setup-model";

const PREFIX = "portal-onboarding-readiness";
/** Where each part is fixed, and what a person needs to fix it there. */
const FIX: Record<
  SetupItem["key"],
  { icon: IconName; path: string; needs: string[] }
> = {
  connections: {
    icon: "plug",
    path: "/integrations/mappings",
    needs: ["mappings.read"],
  },
  settings: {
    icon: "settings",
    path: "/settings/request",
    needs: ["settings.request"],
  },
  workflows: {
    icon: "workflow",
    path: "/workflows/bindings",
    needs: ["workflows.read"],
  },
  labels: {
    icon: "tag",
    path: "/labels/designer",
    needs: ["label_design.read"],
  },
};

function CheckAgain() {
  const t = useTranslations("portal.settings.setup");
  const router = useRouter();
  const [waiting, start] = React.useTransition();
  return (
    <ActionButton
      icon="refresh"
      busy={waiting}
      onClick={() => start(() => router.refresh())}
    >
      {t("again")}
    </ActionButton>
  );
}

export function SetupChecklist({
  setup,
  scopeType,
  scopeId,
  scopeLabel,
}: {
  setup: Setup;
  scopeType: string;
  scopeId: string | null;
  scopeLabel: string | null;
}) {
  const t = useTranslations("portal.settings.setup");
  const words = useAccessWords();
  const format = useFormat();
  const { can, href } = usePortal();
  const rest = setup.items.filter((item) => item.notes.length === 0);
  const open = setup.items.filter((item) => item.notes.length > 0);
  return (
    <Screen className="max-w-4xl" data-testid={`${PREFIX}-ready`}>
      <PageHead
        title={t("title")}
        sub={
          <span data-testid={`${PREFIX}-scope`}>
            {scopeLabel ?? words.scope(scopeType)}
          </span>
        }
      />
      <Card data-testid={`${PREFIX}-overall`}>
        <div className="flex flex-wrap items-center gap-4">
          <Ring
            percent={setup.percent}
            label={t("progress", { percent: setup.percent })}
          />
          <div className="min-w-0 flex-1 basis-48">
            <h2 className="text-[17px] font-semibold">
              {setup.ready
                ? t("ready")
                : setup.open > 0
                  ? t("left", { count: setup.open })
                  : t("notReady")}
            </h2>
            {setup.checkedAt ? (
              <p className="text-ui-muted" data-testid={`${PREFIX}-read-at`}>
                <time dateTime={setup.checkedAt}>
                  {t("checked", { time: format.dateTime(setup.checkedAt) })}
                </time>
              </p>
            ) : null}
          </div>
          <CheckAgain />
        </div>
      </Card>
      {setup.blockers > 0 ? (
        <Notice tone="warning" data-testid={`${PREFIX}-findings-summary`}>
          {t("blockers", { count: setup.blockers })}
        </Notice>
      ) : null}
      <Card>
        <ul
          className="-my-2 divide-y divide-ui-border/60"
          data-testid={`${PREFIX}-cards`}
        >
          {[...open, ...rest].map((item, index) => {
            const fix = FIX[item.key];
            const canFix = fix.needs.every(can);
            return (
              <li
                key={item.key}
                className="flex flex-wrap items-center gap-x-3.5 gap-y-2 py-3"
                data-testid={`${PREFIX}-${item.key}`}
              >
                <Icon
                  name={fix.icon}
                  size={20}
                  className="shrink-0 text-ui-subtle"
                />
                <div className="min-w-0 flex-1 basis-52">
                  <h3 className="font-semibold">
                    {t(`items.${item.key}.title`)}
                  </h3>
                  {item.notes.length === 0 ? (
                    <p className="text-ui-muted">
                      {t(
                        item.total === 0
                          ? "nothingNeeded"
                          : `items.${item.key}.done`,
                      )}
                    </p>
                  ) : (
                    item.notes.map((note) => (
                      <p key={note.key} className="text-ui-muted">
                        {t(`notes.${note.key}`, { count: note.count })}
                      </p>
                    ))
                  )}
                </div>
                {item.total > 0 &&
                !(item.notes.length && item.done === item.total) ? (
                  <Chip tone={item.notes.length ? "warning" : "success"}>
                    <bdi dir="ltr">{`${format.number(item.done)}/${format.number(item.total)}`}</bdi>
                  </Chip>
                ) : item.notes.length ? (
                  <Chip tone="warning">{t("todo")}</Chip>
                ) : null}
                {canFix ? (
                  <ActionLink
                    href={href(fix.path)}
                    kind={index === 0 && item.notes.length ? "main" : "line"}
                    aria-label={t(item.key === "settings" ? "changeNamed" : "openNamed", {
                      name: t(`items.${item.key}.title`),
                    })}
                  >
                    {t(item.key === "settings" ? "change" : "open")}
                  </ActionLink>
                ) : item.notes.length ? (
                  <span className="text-[13px] text-ui-subtle">
                    {t("askAdmin")}
                  </span>
                ) : null}
              </li>
            );
          })}
        </ul>
      </Card>
      {scopeId ? (
        <Technical label={t("technical")}>
          <Facts
            items={[
              {
                label: t("reference"),
                value: formatReferenceValue(scopeId),
                mono: true,
              },
            ]}
          />
        </Technical>
      ) : null}
    </Screen>
  );
}

function Ring({ percent, label }: { percent: number; label: string }) {
  const length = 2 * Math.PI * 30;
  return (
    <svg
      width="72"
      height="72"
      viewBox="0 0 72 72"
      role="img"
      aria-label={label}
      className="shrink-0"
    >
      <circle
        cx="36"
        cy="36"
        r="30"
        fill="none"
        strokeWidth="7"
        className="stroke-ui-highlight"
      />
      <circle
        cx="36"
        cy="36"
        r="30"
        fill="none"
        strokeWidth="7"
        strokeLinecap="round"
        transform="rotate(-90 36 36)"
        strokeDasharray={`${(length * percent) / 100} ${length}`}
        className="stroke-ui-accent"
      />
      <text
        x="36"
        y="41"
        textAnchor="middle"
        direction="ltr"
        className="fill-ui-ink text-[15px] font-semibold"
      >{`${percent}%`}</text>
    </svg>
  );
}

export function SetupUnavailable({
  reason,
  detail,
}: {
  reason: "denied" | "failed" | "platform" | "empty";
  detail?: string | null;
}) {
  const t = useTranslations("portal.settings.setup");
  return (
    <Screen className="max-w-4xl">
      <PageHead title={t("title")} />
      <Notice
        data-testid={`${PREFIX}-${reason === "failed" ? "error" : "blocked"}`}
        tone={reason === "failed" ? "danger" : "info"}
        icon={reason === "denied" ? "key" : "alert"}
        actions={
          reason === "failed" || reason === "empty" ? <CheckAgain /> : null
        }
      >
        <p className="font-medium">{t(`unavailable.${reason}`)}</p>
        <p>{t(`unavailable.${reason}Next`)}</p>
        {detail && reason !== "denied" ? <p className="mt-1 text-[13px]">{detail}</p> : null}
      </Notice>
    </Screen>
  );
}
