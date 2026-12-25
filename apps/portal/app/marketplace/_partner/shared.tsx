"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import { cn, formatUiError, Modal, ModalContent, ModalDescription, ModalTitle } from "@masarx/ui/client";
import { ActionButton, Blank, Chip, Notice, type ButtonKind, type Tone } from "../../_kit";
import { useFormat } from "../../_kit/client";
import { RefusedError, statusTone, text, words, type Price } from "./records";

/** Words and tone for a marketplace status; an unknown one is shown as readable words. */
export function useStatus() {
  const t = useTranslations("portal.contracts.status");
  return React.useCallback(
    (status: unknown): { label: string; tone: Tone } => {
      const key = text(status);
      return { label: key && t.has(key) ? t(key) : words(key), tone: statusTone(key) };
    },
    [t]
  );
}

/** Translated word for a stored key such as a rate or service; anything unknown is shown as readable words. */
export function useWord() {
  const t = useTranslations("portal.contracts.words");
  return React.useCallback((value: unknown) => {
    const key = text(value).toLowerCase();
    return key && t.has(key) ? t(key) : words(value);
  }, [t]);
}

export function usePriceText() {
  const t = useTranslations("portal.contracts");
  const format = useFormat();
  const word = useWord();
  return (price: Price | null) => {
    if (!price) return "";
    const amount = format.money(price.amount, price.currency);
    return price.basis ? t("pricePer", { amount, basis: word(price.basis) }) : amount;
  };
}

/** What to do next after a refusal; backend text never reaches the screen. */
export function useProblem() {
  const t = useTranslations("portal.contracts");
  return (error: unknown) => {
    if (error instanceof FormProblem) return error.message;
    if (error instanceof RefusedError && error.code && t.has(`errors.${error.code}`)) return t(`errors.${error.code}`);
    return formatUiError(error, t("errors.save"));
  };
}

/** A problem with what was typed, already in the person's language. */
export class FormProblem extends Error {}

export type Metric = { label: string; value: React.ReactNode; note?: React.ReactNode; tone?: "warning" };

export function Metrics({ items }: { items: Metric[] }) {
  return (
    <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-2xl border border-ui-border bg-ui-border lg:grid-cols-4">
      {items.map((item) => (
        <div key={item.label} className="flex min-w-0 flex-col gap-1 bg-ui-surface p-4">
          <dt className="text-[13px] text-ui-subtle">{item.label}</dt>
          <dd className={cn("m-0 break-words text-lg font-semibold md:text-xl", item.tone === "warning" && "text-ui-warning-soft-ink")}>
            <bdi>{item.value}</bdi>
            {item.note ? <span className="mt-0.5 block text-[13px] font-normal text-ui-subtle">{item.note}</span> : null}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** One line of a short list: what it is, a second line, a status and one action. */
export function Item({ title, sub, chip, actions, children, ...props }: {
  title: React.ReactNode;
  sub?: React.ReactNode;
  chip?: { label: string; tone: Tone };
  actions?: React.ReactNode;
  children?: React.ReactNode;
} & Omit<React.LiHTMLAttributes<HTMLLIElement>, "title">) {
  return (
    <li {...props} className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-ui-border/70 py-3 first:border-t-0">
      <div className="min-w-0 flex-1 basis-52">
        <div className="break-words font-medium"><bdi>{title}</bdi></div>
        {sub ? <div className="mt-0.5 text-[13px] text-ui-subtle">{sub}</div> : null}
        {children}
      </div>
      {chip ? <Chip tone={chip.tone}>{chip.label}</Chip> : null}
      {actions ? <div className="flex flex-wrap items-center gap-2 max-md:w-full max-md:[&>button]:flex-1">{actions}</div> : null}
    </li>
  );
}

/** A short list that opens in place when it is long. */
export function ShortList<T>({ items, limit = 6, render }: { items: T[]; limit?: number; render: (item: T) => React.ReactNode }) {
  const t = useTranslations("portal.contracts");
  const [all, setAll] = React.useState(false);
  return (
    <>
      <ul className="m-0 list-none p-0">{(all ? items : items.slice(0, limit)).map(render)}</ul>
      {items.length > limit && !all ? (
        <ActionButton kind="quiet" size="sm" onClick={() => setAll(true)}>{t("showAll", { count: items.length })}</ActionButton>
      ) : null}
    </>
  );
}

/**
 * A form or a confirmation in a dialog. It stays open with everything typed when the server refuses,
 * and cannot be sent twice while a request is running.
 */
export function ActionDialog({ title, description, submit, kind = "main", onSubmit, onClose, children, testId }: {
  title: string;
  description?: React.ReactNode;
  submit: string;
  kind?: ButtonKind;
  onSubmit: (data: FormData) => Promise<void>;
  onClose: () => void;
  children?: React.ReactNode;
  testId: string;
}) {
  const t = useTranslations("portal.contracts");
  const problem = useProblem();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const running = React.useRef(false);
  const send = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError("");
    try {
      await onSubmit(new FormData(event.currentTarget));
    } catch (reason) {
      setError(problem(reason));
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  return (
    <Modal open onOpenChange={(open: boolean) => (open || running.current ? undefined : onClose())}>
      <ModalContent {...(description ? {} : { "aria-describedby": undefined })} data-testid={testId} className="text-sm text-ui-ink max-md:p-4">
        <form onSubmit={(event) => void send(event)} className="flex flex-col gap-4">
          <ModalTitle>{title}</ModalTitle>
          {description ? <ModalDescription>{description}</ModalDescription> : null}
          {children}
          {error ? <Notice tone="danger" role="alert" data-testid={`${testId}-error`}>{error}</Notice> : null}
          <div className="flex flex-wrap justify-end gap-2 max-md:[&>*]:flex-1">
            <ActionButton disabled={busy} onClick={onClose}>{t("cancel")}</ActionButton>
            <ActionButton type="submit" kind={kind} busy={busy} data-testid={`${testId}-submit`}>{submit}</ActionButton>
          </div>
        </form>
      </ModalContent>
    </Modal>
  );
}

/** Says once that an action worked, until the person closes it or does something else. */
export function DoneNotice({ message, onClose, testId }: { message: string; onClose: () => void; testId: string }) {
  const t = useTranslations("portal.contracts");
  return (
    <div role="status" className={message ? undefined : "absolute"}>
      {message ? (
        <Notice tone="success" icon="check" data-testid={testId} actions={<ActionButton kind="quiet" size="sm" icon="x" aria-label={t("close")} onClick={onClose} />}>
          {message}
        </Notice>
      ) : null}
    </div>
  );
}

export function ReadFailed({ error, onRetry, children }: { error: unknown; onRetry: () => void; children: string }) {
  const t = useTranslations("portal.contracts");
  return (
    <Blank action={<ActionButton icon="refresh" onClick={onRetry}>{t("retry")}</ActionButton>}>
      <p role="alert">{formatUiError(error, children)}</p>
    </Blank>
  );
}

export function NoAccess({ children }: { children: React.ReactNode }) {
  return (
    <div className="rounded-2xl border border-ui-border bg-ui-surface" data-testid="portal-marketplace-no-access">
      <Blank>{children}</Blank>
    </div>
  );
}

export function LoadingBlock() {
  const t = useTranslations("portal.contracts");
  return (
    <div role="status" aria-label={t("loading")} aria-busy="true" className="flex flex-col gap-4">
      {["h-24", "h-52", "h-40"].map((height) => (
        <div key={height} className={cn("rounded-2xl border border-ui-border bg-ui-surface motion-safe:animate-pulse", height)} />
      ))}
    </div>
  );
}

