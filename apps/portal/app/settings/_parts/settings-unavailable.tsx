"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { ActionButton, ActionLink, Notice, PageHead, Screen } from "../../_kit";
import { usePortal } from "../../_kit/client";

/** Settings could not be read, or this person may not change them. */
export function SettingsUnavailable({
  denied = false,
  back = false,
  detail,
  testId,
}: {
  denied?: boolean;
  back?: boolean;
  detail?: string | null;
  testId: string;
}) {
  const t = useTranslations("portal.settings.change");
  const { href } = usePortal();
  const router = useRouter();
  const [waiting, start] = React.useTransition();
  return (
    <Screen>
      <PageHead
        title={t("title")}
        back={{ href: href("/settings/readiness"), label: t("back") }}
      />
      <Notice
        data-testid={testId}
        tone={denied ? "info" : "danger"}
        icon={denied ? "key" : "alert"}
        actions={
          denied ? (
            back ? (
              <ActionLink size="sm" href={href("/settings/request")}>
                {t("others")}
              </ActionLink>
            ) : (
              <ActionLink size="sm" href={href("/access")}>
                {t("mine")}
              </ActionLink>
            )
          ) : (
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
        <p className="font-medium">{t(denied ? "denied" : "failed")}</p>
        {denied ? <p>{t("deniedNext")}</p> : null}
        {detail && !denied ? <p className="mt-1 text-[13px]">{detail}</p> : null}
      </Notice>
    </Screen>
  );
}
