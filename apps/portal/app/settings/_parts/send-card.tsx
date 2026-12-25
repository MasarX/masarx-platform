"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import {
  ActionButton,
  ActionLink,
  Card,
  Chip,
  Facts,
  Field,
  fieldClasses,
  Notice,
  Technical,
} from "../../_kit";
import { usePortal } from "../../_kit/client";
import { TypedTimeNote } from "../../_kit/typed-time-note";
import { momentInZone, type RequestResult } from "./request";

/** Why, from when, and the one button that sends a change for approval. Used by access and settings changes. */
export function SendCard({
  changes,
  count,
  blocked,
  busy,
  result,
  prefix,
  reasonTestId,
  startTestId,
  submitTestId,
  reason,
  onReason,
  start,
  onStart,
  children,
}: {
  changes: React.ReactNode[];
  count: number;
  blocked?: React.ReactNode;
  busy: boolean;
  result: RequestResult;
  prefix: string;
  reasonTestId: string;
  startTestId: string;
  submitTestId: string;
  reason: string;
  onReason: (value: string) => void;
  start: string;
  onStart: (value: string) => void;
  children?: React.ReactNode;
}) {
  const t = useTranslations("portal.settings.send");
  const { timeZone } = usePortal();
  const [all, setAll] = React.useState(false);
  const moment = start ? momentInZone(start, timeZone) : null;
  const listed = all ? changes : changes.slice(0, 6);
  return (
    <Card
      title={t("title")}
      actions={
        <Chip tone={count ? "info" : "neutral"}>{t("count", { count })}</Chip>
      }
    >
      <div className="flex flex-col gap-4">
        <div aria-live="polite">
          {changes.length === 0 ? (
            <p className="text-ui-muted">{t("none")}</p>
          ) : (
            <ul className="list-disc space-y-1 ps-5">
              {listed.map((change, index) => (
                <li key={index} className="break-words">
                  {change}
                </li>
              ))}
            </ul>
          )}
        </div>
        {changes.length > 6 ? (
          <ActionButton
            kind="quiet"
            size="sm"
            className="self-start"
            onClick={() => setAll(!all)}
          >
            {all ? t("fewer") : t("more", { count: changes.length - 6 })}
          </ActionButton>
        ) : null}
        <Field
          label={t("why")}
          optional={t("optional")}
          htmlFor={`${prefix}-why`}
        >
          <input
            name="change_reason"
            value={reason}
            onChange={(event) => onReason(event.target.value)}
            disabled={busy}
            maxLength={500}
            className={fieldClasses}
            data-testid={reasonTestId}
          />
        </Field>
        <Field
          label={t("from")}
          hint={t("fromHint")}
          htmlFor={`${prefix}-from`}
        >
          <input
            type="datetime-local"
            value={start}
            onChange={(event) => onStart(event.target.value)}
            disabled={busy}
            className={fieldClasses}
            data-testid={startTestId}
          />
        </Field>
        <TypedTimeNote />
        <input
          type="hidden"
          name="effective_from"
          value={start ? (moment ?? start) : ""}
        />
        {result.status === "error" ? (
          <Notice tone="danger" role="alert" data-testid={`${prefix}-error`}>
            <p>{t(`errors.${result.code ?? "failed"}`)}</p>
            {result.detail ? (
              <p className="mt-1 text-[13px]">{result.detail}</p>
            ) : null}
          </Notice>
        ) : null}
        {blocked && count > 0 ? (
          <p
            className="text-[13px] text-ui-muted"
            data-testid={`${prefix}-submit-blocked`}
          >
            {blocked}
          </p>
        ) : null}
        <ActionButton
          type="submit"
          kind="main"
          icon="send"
          busy={busy}
          disabled={count === 0 || Boolean(blocked)}
          data-testid={submitTestId}
        >
          {busy ? t("sending") : t("submit")}
        </ActionButton>
        {children}
      </div>
    </Card>
  );
}

/** After sending: what happens next, and the numbers support may ask for. */
export function SentCard({
  result,
  prefix,
  again,
}: {
  result: RequestResult;
  prefix: string;
  again: string;
}) {
  const t = useTranslations("portal.settings.send");
  const { can, href } = usePortal();
  const ref = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => ref.current?.focus(), []);
  return (
    <div
      ref={ref}
      tabIndex={-1}
      className="flex flex-col gap-4 rounded-2xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent"
      data-testid={`${prefix}-success`}
    >
      <Card title={t("sentTitle")} role="status">
        <p className="text-ui-muted">{t("sentNext")}</p>
        <div className="mt-4 flex flex-wrap gap-2">
          {can("manual_review.read") ? (
            <ActionLink href={href("/workflows/queue")} kind="main">
              {t("openReviews")}
            </ActionLink>
          ) : null}
          {/* A full load, so the next change starts from what is in force now. */}
          <a
            href={href(again)}
            className="inline-flex min-h-[44px] items-center rounded-[var(--ui-radius-control)] border border-ui-border-strong px-4 font-semibold text-ui-ink no-underline hover:bg-ui-highlight focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent md:min-h-[38px]"
          >
            {t("another")}
          </a>
        </div>
      </Card>
      <Technical label={t("technical")}>
        <Facts
          items={[
            { label: t("versionId"), value: result.versionId, mono: true },
            { label: t("eventId"), value: result.eventId, mono: true },
          ]}
        />
      </Technical>
    </div>
  );
}
