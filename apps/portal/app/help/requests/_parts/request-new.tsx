"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { cn, formatUiError } from "@masarx/ui/client";
import { useUnsavedChangesGuard } from "../../../../../../packages/ui/src/use-unsaved-changes";
import {
  ActionButton,
  ActionLink,
  Blank,
  Card,
  Choice,
  Field,
  fieldClasses,
  Notice,
  PageHead,
  Screen,
} from "../../../_kit";
import { usePortal, type Row } from "../../../_kit/client";
import { FileField, useFileError } from "./files";
import { canAskSupport, REQUESTS, sendMessage, text } from "./requests";

export const TOPICS = [
  "damaged",
  "delivery",
  "cash",
  "invoice",
  "other",
] as const;
type Topic = (typeof TOPICS)[number];

/** Opens a request about the person's own work: what it is about, the shipment when there is one, and the details. */
export function NewRequest({ shipmentId }: { shipmentId: string | null }) {
  const t = useTranslations("portal.requests");
  const router = useRouter();
  const { can, href, scopeType, scopeId } = usePortal();
  const allowed = canAskSupport(scopeType, can) && Boolean(scopeId);
  const isSender = scopeType === "sender";
  // A sender's request also names its client, which only the sender's own record holds.
  const sender = useQuery({
    queryKey: ["portal-own-sender", scopeId],
    enabled: allowed && isSender,
    queryFn: () =>
      createUiClient().getResource("senders", scopeId!) as Promise<Row | null>,
  });
  const given = useQuery({
    queryKey: ["portal-support-shipment", shipmentId],
    enabled: allowed && Boolean(shipmentId),
    queryFn: () =>
      createUiClient().getResource(
        "shipments",
        shipmentId!,
      ) as Promise<Row | null>,
  });
  const [topic, setTopic] = React.useState<Topic | null>(null);
  const [subject, setSubject] = React.useState("");
  const [typed, setTyped] = React.useState<string | null>(null);
  const [details, setDetails] = React.useState("");
  const [file, setFile] = React.useState<File | null>(null);
  /** The same details and file keep their key, so sending them again after an unclear answer adds them once. */
  const [fileKey, setFileKey] = React.useState(() => crypto.randomUUID());
  const fileError = useFileError();
  const [checked, setChecked] = React.useState(false);
  const [noShipment, setNoShipment] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  /** Opened, but the details did not reach it: trying again sends only the details. */
  const [opened, setOpened] = React.useState<string | null>(null);
  const [key, setKey] = React.useState(() => crypto.randomUUID());
  const [sent, setSent] = React.useState(false);
  const form = React.useRef<HTMLFormElement>(null);
  const tracking = typed ?? text(given.data?.tracking_number);
  useUnsavedChangesGuard({
    enabled: allowed,
    isSubmitting: saving || sent,
    hasChanges: Boolean(topic || subject || details || typed || file),
    warningMessage: t("new.leave"),
  });

  const back = { href: href("/help"), label: t("support") };
  if (!allowed) {
    return (
      <Screen narrow data-testid="portal-support-request-denied">
        <PageHead title={t("new.title")} back={back} />
        <Card>
          <Blank>{t("new.denied")}</Blank>
        </Card>
      </Screen>
    );
  }

  const change = (set: () => void) => {
    set();
    setNoShipment(false);
    setKey(crypto.randomUUID());
  };
  const missing = {
    topic: !topic,
    subject: topic === "other" && !subject.trim(),
    details: !details.trim(),
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setChecked(true);
    const first = missing.topic
      ? `[name="topic"]`
      : missing.subject
        ? "#request-subject"
        : missing.details
          ? "#request-details"
          : null;
    if (first) return form.current?.querySelector<HTMLElement>(first)?.focus();
    if (saving) return;
    setSaving(true);
    setError(null);
    setNoShipment(false);
    const ui = createUiClient();
    let caseId = opened;
    try {
      if (!caseId) {
        let shipment: Row | null = null;
        const number = tracking.trim();
        if (number && number === text(given.data?.tracking_number))
          shipment = given.data!;
        else if (number) {
          const found = await ui.listResource(
            "shipment_directory",
            { tracking_number: number },
            10,
            0,
            null,
          );
          shipment =
            (found.items as Row[]).find(
              (row) =>
                text(row.tracking_number).toLowerCase() ===
                number.toLowerCase(),
            ) ?? null;
          if (!shipment) {
            setNoShipment(true);
            form.current
              ?.querySelector<HTMLElement>("#request-tracking")
              ?.focus();
            return;
          }
        }
        const result = await ui.rpc<{ support_case_id?: string } | null>(
          "create_support_case_v1",
          {
            p_args: {
              client_id: isSender ? text(sender.data?.client_id) : scopeId,
              ...(isSender ? { sender_id: scopeId } : {}),
              subject:
                topic === "other" ? subject.trim() : t(`topics.${topic!}`),
              priority: "medium",
              channel: "in_app",
              ...(shipment
                ? {
                    resource_type: "shipment",
                    resource_id: shipment.id,
                    metadata: { tracking_number: shipment.tracking_number },
                  }
                : {}),
              idempotency_key: key,
            },
          },
        );
        caseId = result?.support_case_id ?? null;
        if (!caseId) throw new Error("no support case");
        setOpened(caseId);
      }
      if (file)
        await ui.sendSupportCaseFile({
          caseId,
          file,
          body: details.trim(),
          idempotencyKey: fileKey,
        });
      else
        await sendMessage(ui, {
          caseId,
          body: details.trim(),
          inbound: true,
          known: 0,
        });
      setSent(true);
      router.push(
        href(
          can("support.read")
            ? `${REQUESTS}?id=${encodeURIComponent(caseId)}`
            : "/help",
        ),
      );
    } catch (cause) {
      setError(
        fileError(cause, t(caseId ? "new.detailsFailed" : "new.failed")),
      );
    } finally {
      setSaving(false);
    }
  };

  const noClient =
    isSender &&
    (sender.isError || (sender.isSuccess && !text(sender.data?.client_id)));
  return (
    <Screen narrow data-testid="portal-support-request-new-ready">
      <PageHead title={t("new.title")} back={back} />
      <Card>
        <form
          ref={form}
          className="flex flex-col gap-5"
          onSubmit={submit}
          noValidate
        >
          {noClient ? (
            <Notice
              tone="danger"
              role="alert"
              actions={
                <ActionButton size="sm" onClick={() => void sender.refetch()}>
                  {t("retry")}
                </ActionButton>
              }
            >
              {sender.error
                ? formatUiError(sender.error, t("new.senderFailed"))
                : t("new.senderWithoutClient")}
            </Notice>
          ) : null}
          <fieldset
            disabled={Boolean(opened)}
            aria-describedby={
              checked && missing.topic ? "request-topic-note" : undefined
            }
          >
            <legend className="mb-1.5 font-medium">{t("new.topic")}</legend>
            <div className="grid gap-2 sm:grid-cols-2">
              {TOPICS.map((value) => (
                <Choice
                  key={value}
                  name="topic"
                  value={value}
                  checked={topic === value}
                  onChange={() => change(() => setTopic(value))}
                  label={t(`topics.${value}`)}
                />
              ))}
            </div>
            {checked && missing.topic ? (
              <p
                id="request-topic-note"
                role="alert"
                className="mt-1.5 text-[13px] text-ui-danger"
              >
                {t("new.chooseTopic")}
              </p>
            ) : null}
          </fieldset>
          {topic === "other" ? (
            <Field
              htmlFor="request-subject"
              label={t("new.subject")}
              error={
                checked && missing.subject ? t("new.enterSubject") : undefined
              }
            >
              <input
                className={fieldClasses}
                dir="auto"
                maxLength={120}
                disabled={Boolean(opened)}
                value={subject}
                onChange={(event) =>
                  change(() => setSubject(event.target.value))
                }
              />
            </Field>
          ) : null}
          <Field
            htmlFor="request-tracking"
            label={t("new.tracking")}
            optional={t("new.optional")}
            error={noShipment ? t("new.noShipment") : undefined}
          >
            <input
              className={cn(fieldClasses, "font-mono")}
              dir="ltr"
              autoComplete="off"
              disabled={
                Boolean(opened) || (Boolean(shipmentId) && given.isPending)
              }
              value={tracking}
              onChange={(event) => change(() => setTyped(event.target.value))}
            />
          </Field>
          <Field
            htmlFor="request-details"
            label={t("new.details")}
            hint={t("new.detailsHint")}
            error={
              checked && missing.details ? t("new.enterDetails") : undefined
            }
          >
            <textarea
              rows={5}
              dir="auto"
              className={cn(fieldClasses, "py-2")}
              value={details}
              onChange={(event) => {
                setDetails(event.target.value);
                setFileKey(crypto.randomUUID());
              }}
            />
          </Field>
          <FileField
            id="request-file"
            file={file}
            disabled={saving}
            onPick={(next) => {
              setFile(next);
              setFileKey(crypto.randomUUID());
            }}
          />
          {error ? (
            <Notice tone="danger" role="alert">
              {error}
            </Notice>
          ) : null}
          <div className="flex flex-wrap justify-end gap-2">
            <ActionLink href={href("/help")}>{t("new.cancel")}</ActionLink>
            <ActionButton
              type="submit"
              kind="main"
              busy={saving}
              disabled={noClient || (isSender && sender.isPending)}
              data-testid="portal-support-request-submit"
            >
              {t(opened ? "new.sendDetails" : "new.send")}
            </ActionButton>
          </div>
        </form>
      </Card>
    </Screen>
  );
}
