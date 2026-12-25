"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { ActionButton, Notice, Screen } from "../../_kit";
import { AccessHead } from "./access-head";

/** Access could not be read, or this person may not see it. The two are never mixed up. */
export function AccessUnavailable({
  current,
  denied = false,
  detail,
  actions,
  testId,
}: {
  current: "mine" | "roles" | "request";
  denied?: boolean;
  detail?: string | null;
  actions?: React.ReactNode;
  testId: string;
}) {
  const t = useTranslations("portal.settings.access");
  const router = useRouter();
  const [waiting, start] = React.useTransition();
  return (
    <Screen>
      <AccessHead current={current} actions={actions} />
      <Notice
        data-testid={testId}
        tone={denied ? "info" : "danger"}
        icon={denied ? "key" : "alert"}
        actions={
          denied ? null : (
            <ActionButton
              size="sm"
              icon="refresh"
              busy={waiting}
              onClick={() => start(() => router.refresh())}
            >
              {t("retry")}
            </ActionButton>
          )
        }
      >
        <p className="font-medium">
          {denied ? t("denied.title") : t("failed")}
        </p>
        {denied ? <p>{t("denied.next")}</p> : null}
        {detail ? <p className="mt-1 text-[13px]">{detail}</p> : null}
      </Notice>
    </Screen>
  );
}
