"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { reportClientError } from "@masarx/ui/client";
import { resolveRequestIdFromDigest } from "../../../../packages/ui/src/reporting";
import { isAccessRefusalUiError } from "../../../../packages/ui/src/utils";
import { ActionButton, buttonClasses } from "../_kit";
import { PageState } from "./state";

type Props = { error: Error & { digest?: string }; reset: () => void };

export function PageError({ error, reset }: Props) {
  const t = useTranslations("portal.frame.states");
  const router = useRouter();
  const safeReference = resolveRequestIdFromDigest(error.digest);
  React.useEffect(() => {
    reportClientError(error, {
      context: "AppErrorPage",
      digest: safeReference,
      requestId: safeReference,
      includeDetails: false,
    });
  }, [error, safeReference]);
  if (isAccessRefusalUiError(error)) return <NoAccess />;
  return (
    <PageState
      icon="alert"
      role="alert"
      title={t("error.title")}
      data-testid="portal-page-error"
      actions={
        <ActionButton
          kind="main"
          icon="refresh"
          onClick={() => {
            reset();
            router.refresh();
          }}
        >
          {t("retry")}
        </ActionButton>
      }
    >
      <p>{t("error.text")}</p>
      {safeReference ? (
        <p className="mt-2 text-xs text-ui-subtle">
          {t("error.reference")} <bdi className="font-mono">{safeReference}</bdi>
        </p>
      ) : null}
    </PageState>
  );
}

/** For a page this person may not open. The server has already refused; this only says so. */
export function NoAccess() {
  const t = useTranslations("portal.frame.states");
  return (
    <PageState
      icon="key"
      title={t("noAccess.title")}
      data-testid="portal-no-access"
      actions={
        <Link href="/" className={buttonClasses("line")}>
          {t("home")}
        </Link>
      }
    >
      {t("noAccess.text")}
    </PageState>
  );
}

export function NotFound() {
  const t = useTranslations("portal.frame.states");
  return (
    <PageState
      icon="search"
      title={t("notFound.title")}
      data-testid="portal-not-found"
      actions={
        <Link href="/" className={buttonClasses("main")}>
          {t("home")}
        </Link>
      }
    >
      {t("notFound.text")}
    </PageState>
  );
}

/** Signed in, but the account, its access and menu could not be read. */
export function AccountUnavailable({ signOutHref }: { signOutHref: string }) {
  const t = useTranslations("portal.frame.states");
  return (
    <PageState
      icon="alert"
      role="alert"
      title={t("account.title")}
      data-testid="portal-context-unavailable"
      actions={
        <>
          <ActionButton kind="main" icon="refresh" onClick={() => window.location.reload()}>
            {t("retry")}
          </ActionButton>
          <a href={signOutHref} className={buttonClasses("line")}>
            {t("signOut")}
          </a>
        </>
      }
    >
      {t("account.text")}
    </PageState>
  );
}
