"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import { ActionLink, Blank, Card, PageHead, Screen } from "../../../_kit";
import { useIsPhone, usePortal } from "../../../_kit/client";
import { Designer, type DesignerProps } from "./designer";

/** Designing a label needs room for the label and its tools, so a phone gets a plain answer instead of a broken page. */
export function LabelDesignerPage(props: DesignerProps) {
  const t = useTranslations("portal.designer");
  const { can, href } = usePortal();
  if (!useIsPhone()) return <Designer {...props} />;
  return (
    <Screen data-testid={`${props.testIdPrefix}-phone`}>
      <PageHead title={t("title")} />
      <Card>
        <Blank
          action={
            can("labels.read") ? (
              <ActionLink href={href("/resources/labels")} kind="main">
                {t("phone.labels")}
              </ActionLink>
            ) : null
          }
        >
          <p className="font-medium text-ui-ink">{t("phone.title")}</p>
          <p className="mt-1">{t("phone.next")}</p>
        </Blank>
      </Card>
    </Screen>
  );
}
