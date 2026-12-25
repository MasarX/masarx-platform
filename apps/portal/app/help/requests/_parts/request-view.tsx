"use client";

import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { cn, formatUiError } from "@masarx/ui/client";
import {
  ActionButton,
  ActionLink,
  Blank,
  Card,
  Chip,
  Field,
  fieldClasses,
  Notice,
  PageHead,
  Screen,
} from "../../../_kit";
import { useFormat, usePortal, type Row } from "../../../_kit/client";
import {
  canAskSupport,
  isOver,
  readMessages,
  REQUESTS,
  sendMessage,
  text,
  trackingOf,
  useRequestWords,
} from "./requests";
import { FileField, OpenFile, readFiles, useFileError } from "./files";

/** One request on its own address. */
export function RequestPage({ id }: { id: string }) {
  const t = useTranslations("portal.requests");
  const kit = useTranslations("portal.kit.list");
  const words = useRequestWords();
  const { can, href } = usePortal();
  const request = useQuery({
    queryKey: ["portal-support-request", id],
    enabled: can("support.read"),
    queryFn: () =>
      createUiClient().getResource("support_cases", id) as Promise<Row | null>,
  });
  const row = request.data;
  const status = row ? words.status(row.status) : null;
  return (
    <Screen narrow data-testid="portal-support-request-ready">
      <PageHead
        back={{ href: href(REQUESTS), label: t("title") }}
        title={row ? <bdi>{words.name(row)}</bdi> : t("one")}
        sub={
          row && trackingOf(row) ? (
            <bdi className="font-mono">{trackingOf(row)}</bdi>
          ) : null
        }
        status={status ? <Chip tone={status.tone}>{status.label}</Chip> : null}
      />
      <Card>
        {!can("support.read") ? (
          <Blank>{t("denied")}</Blank>
        ) : row ? (
          <Conversation row={row} />
        ) : request.isPending ? (
          <div
            role="status"
            aria-label={kit("loading")}
            className="h-40 rounded-lg bg-ui-highlight motion-safe:animate-pulse"
          />
        ) : request.error ? (
          <Blank
            action={
              <ActionButton
                icon="refresh"
                onClick={() => void request.refetch()}
              >
                {kit("retry")}
              </ActionButton>
            }
          >
            <p role="alert">{formatUiError(request.error, t("loadFailed"))}</p>
          </Blank>
        ) : (
          <Blank
            action={
              <ActionLink href={href(REQUESTS)}>{t("toList")}</ActionLink>
            }
          >
            {t("notFound")}
          </Blank>
        )}
      </Card>
    </Screen>
  );
}

/** What was written, oldest first, and a box to answer while the request is open. */
export function Conversation({ row }: { row: Row }) {
  const t = useTranslations("portal.requests");
  const kit = useTranslations("portal.kit.list");
  const format = useFormat();
  const queries = useQueryClient();
  const { can, href, scopeType } = usePortal();
  const id = text(row.id);
  const tracking = trackingOf(row);
  const own = scopeType === "client" || scopeType === "sender";
  const over = isOver(row.status);
  const key = ["portal-support-messages", id];
  const messages = useQuery({
    queryKey: key,
    queryFn: () => readMessages(createUiClient(), id),
  });
  const files = useQuery({
    queryKey: ["portal-support-files", id],
    queryFn: () => readFiles(createUiClient(), id),
  });
  const fileError = useFileError();
  const [body, setBody] = React.useState("");
  const [file, setFile] = React.useState<File | null>(null);
  /** The same text and file keep their key, so sending them again after an unclear answer adds them once. */
  const [fileKey, setFileKey] = React.useState(() => crypto.randomUUID());
  const [sending, setSending] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const send = async (event: React.FormEvent) => {
    event.preventDefault();
    const words = body.trim();
    if (sending) return;
    if (!words && !file) return setError(t("reply.empty"));
    setSending(true);
    setError(null);
    try {
      if (file)
        await createUiClient().sendSupportCaseFile({
          caseId: id,
          file,
          body: words,
          idempotencyKey: fileKey,
        });
      else
        await sendMessage(createUiClient(), {
          caseId: id,
          body: words,
          inbound: own,
          known: messages.data?.length ?? 0,
        });
      setBody("");
      setFile(null);
      setFileKey(crypto.randomUUID());
      await Promise.all([
        queries.invalidateQueries({ queryKey: key }),
        queries.invalidateQueries({ queryKey: ["portal-support-files", id] }),
      ]);
    } catch (cause) {
      setError(fileError(cause, t("reply.failed")));
    } finally {
      setSending(false);
    }
  };

  return (
    <div
      className="flex flex-col gap-4"
      data-testid="portal-support-conversation"
    >
      {tracking ? (
        <div>
          <ActionLink
            size="sm"
            icon="package"
            href={href(`/tracking?tracking=${encodeURIComponent(tracking)}`)}
          >
            {t("track")}
          </ActionLink>
        </div>
      ) : null}
      {messages.isPending ? (
        <div
          role="status"
          aria-label={kit("loading")}
          className="h-20 rounded-lg bg-ui-highlight motion-safe:animate-pulse"
        />
      ) : messages.error ? (
        <div className="flex flex-wrap items-center gap-3">
          <p role="alert" className="min-w-0 flex-1">
            {formatUiError(messages.error, t("messagesFailed"))}
          </p>
          <ActionButton
            size="sm"
            icon="refresh"
            onClick={() => void messages.refetch()}
          >
            {kit("retry")}
          </ActionButton>
        </div>
      ) : messages.data.length ? (
        <ol className="flex flex-col gap-3">
          {messages.data.map((message) => {
            const mine = (message.direction === "inbound") === own;
            const sent = (files.data ?? []).filter(
              (item) => item.message_id === text(message.id),
            );
            return (
              <li
                key={text(message.id)}
                className={cn(
                  "max-w-[85%] rounded-2xl px-3 py-2",
                  mine
                    ? "self-end bg-ui-accent-soft text-ui-accent-soft-ink"
                    : "self-start bg-ui-highlight",
                )}
              >
                <div className="text-[13px] font-medium">
                  {t(mine ? "you" : own ? "them" : "customer")}
                </div>
                {text(message.body) || !sent.length ? (
                  <p dir="auto" className="whitespace-pre-wrap break-words">
                    {text(message.body) || t("noText")}
                  </p>
                ) : null}
                {sent.map((item) => (
                  <OpenFile key={item.message_id} file={item} />
                ))}
                <time
                  dateTime={text(message.created_at)}
                  className="text-xs opacity-90"
                >
                  {format.dateTime(message.created_at)}
                </time>
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="text-ui-muted">{t("noMessages")}</p>
      )}
      {files.error ? (
        <div className="flex flex-wrap items-center gap-3">
          <p role="alert" className="min-w-0 flex-1">
            {t("files.loadFailed")}
          </p>
          <ActionButton
            size="sm"
            icon="refresh"
            onClick={() => void files.refetch()}
          >
            {kit("retry")}
          </ActionButton>
        </div>
      ) : null}
      {over ? (
        <Notice
          tone="neutral"
          icon="check"
          actions={
            canAskSupport(scopeType, can) ? (
              <ActionLink size="sm" href={href(`${REQUESTS}/new`)}>
                {t("new.open")}
              </ActionLink>
            ) : null
          }
        >
          {t("over")}
        </Notice>
      ) : can("support.write") ? (
        <form className="flex flex-col gap-3" onSubmit={send} noValidate>
          <Field
            htmlFor={`reply-${id}`}
            label={t("reply.label")}
            error={error ?? undefined}
          >
            <textarea
              rows={3}
              dir="auto"
              className={cn(fieldClasses, "py-2")}
              value={body}
              onChange={(event) => {
                setBody(event.target.value);
                setFileKey(crypto.randomUUID());
              }}
            />
          </Field>
          <FileField
            id={`reply-file-${id}`}
            file={file}
            disabled={sending}
            onPick={(next) => {
              setFile(next);
              setFileKey(crypto.randomUUID());
            }}
          />
          <div className="flex justify-end">
            <ActionButton
              type="submit"
              kind="main"
              icon="send"
              busy={sending}
              disabled={messages.isPending}
              data-testid="portal-support-reply-send"
            >
              {t("reply.send")}
            </ActionButton>
          </div>
        </form>
      ) : null}
    </div>
  );
}
