"use client";

import * as React from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { cn, formatUiError, Modal, ModalContent, ModalTitle } from "@masarx/ui/client";
import { ActionButton, ActionLink, Blank, Card, Notice, PageHead, Screen } from "../../_kit";
import { usePortal } from "../../_kit/client";

export const linkClasses =
  "font-medium text-ui-accent underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent rounded";

/** Dialog with a title, a body and its actions. It stays open while `busy`. */
export function Dialog({ open, onClose, title, busy, actions, children, testId }: {
  open: boolean;
  onClose: () => void;
  title: React.ReactNode;
  busy?: boolean;
  actions?: React.ReactNode;
  children: React.ReactNode;
  testId?: string;
}) {
  const t = useTranslations("portal.templates");
  return (
    <Modal open={open} onOpenChange={(next: boolean) => (next || busy ? undefined : onClose())}>
      <ModalContent aria-describedby={undefined} data-testid={testId} className="text-sm text-ui-ink">
        <ModalTitle>{title}</ModalTitle>
        <div className="mt-3 flex flex-col gap-4">{children}</div>
        <div className="mt-5 flex flex-wrap justify-end gap-2 max-md:[&>*]:flex-1">
          <ActionButton onClick={onClose} disabled={busy}>{t("cancel")}</ActionButton>
          {actions}
        </div>
      </ModalContent>
    </Modal>
  );
}

export function Loading({ rows = 4 }: { rows?: number }) {
  const t = useTranslations("portal.kit.list");
  return (
    <div role="status" aria-busy="true" aria-label={t("loading")} className="flex flex-col gap-3 py-2">
      {Array.from({ length: rows }, (_, index) => (
        <span key={index} className="h-4 rounded bg-ui-highlight motion-safe:animate-pulse" style={{ width: `${80 - index * 12}%` }} />
      ))}
    </div>
  );
}

/** A read that failed is never shown as an empty one. */
export function Failed({ error, onRetry, message, testId }: { error: unknown; onRetry?: () => void; message: string; testId?: string }) {
  const t = useTranslations("portal.kit.list");
  return (
    <div data-testid={testId}>
      <Blank action={onRetry ? <ActionButton icon="refresh" onClick={onRetry}>{t("retry")}</ActionButton> : null}>
        <p role="alert">{formatUiError(error, message)}</p>
      </Blank>
    </div>
  );
}

export function ActionError({ children }: { children: React.ReactNode }) {
  return <Notice tone="danger" role="alert">{children}</Notice>;
}

/** Shown instead of a screen the person's role does not include. The server refuses the data in any case. */
export function NotAllowed({ title, testId }: { title: string; testId: string }) {
  const t = useTranslations("portal.templates");
  return (
    <Screen data-testid={testId}>
      <PageHead title={title} />
      <Card><Blank>{t("notAllowed")}</Blank></Card>
    </Screen>
  );
}

const SECTIONS = [
  ["workflows", "/workflows/templates"],
  ["bindings", "/workflows/bindings"],
  ["duplicates", "/workflows/overlaps"],
] as const;

/** Templates, when they start, and duplicates are three views of the same thing, each with its own address. The head stays the same so nothing jumps. */
export function WorkflowSections({ current }: { current: (typeof SECTIONS)[number][0] }) {
  const t = useTranslations("portal.templates.sections");
  const words = useTranslations("portal.templates");
  const { can, href } = usePortal();
  return (
    <>
    <PageHead
      title={words("title")}
      actions={can("workflow_runs.write") ? <ActionLink kind="main" icon="plus" href={href("/workflows/templates/new")}>{words("new")}</ActionLink> : null}
    />
    <nav aria-label={t("label")} className="flex gap-1 overflow-x-auto border-b border-ui-border">
      {SECTIONS.map(([key, path]) => (
        <Link
          key={key}
          href={href(path)}
          aria-current={key === current ? "page" : undefined}
          className={cn(
            "inline-flex min-h-[44px] shrink-0 items-center border-b-2 px-3 font-medium no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ui-accent md:min-h-[38px]",
            key === current ? "border-ui-accent text-ui-ink" : "border-transparent text-ui-muted hover:text-ui-ink"
          )}
        >
          {t(key)}
        </Link>
      ))}
    </nav>
    </>
  );
}
