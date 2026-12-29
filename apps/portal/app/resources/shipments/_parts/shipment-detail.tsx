"use client";

import * as React from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { cn } from "@masarx/ui/client";
import {
  ActionButton,
  ActionLink,
  buttonClasses,
  Card,
  Chip,
  Facts,
  Icon,
  Notice,
  PageHead,
  Screen,
  Split,
  Technical,
} from "../../../_kit";
import { useFormat, usePortal, useShipmentStatus } from "../../../_kit/client";
import { canAskSupport, REQUESTS } from "../../../help/requests/_parts/requests";
import type { ShipmentCore, StaffChange } from "./shipment-data";
import {
  detailSearch,
  isLate,
  listRead,
  listSearch,
  progressStep,
  shipmentList,
} from "./shipment-source";

type Core = Extract<ShipmentCore, { state: "ready" }>;
const text = (value: unknown) =>
  typeof value === "string" ? value.trim() : "";
const STEPS = ["created", "pickedUp", "moving", "delivered"] as const;

/** Shown in words elsewhere on the page. */
const PLACED = new Set([
  "tracking_number",
  "status",
  "client_reference_number",
  "carrier_reference_number",
  "service_type",
  "box_count",
  "cod_amount",
  "cod_currency",
  "promised_delivery_date",
  "promised_window_start_at",
  "promised_window_end_at",
  "estimated_delivery_date",
  "estimated_window_start_at",
  "estimated_window_end_at",
  "delivered_at",
  "special_instructions",
  "created_at",
  "destination_city",
]);
const isId = (key: string) => key === "id" || key.endsWith("_id");
const isTime = (value: unknown) =>
  typeof value === "string" && /^\d{4}-\d{2}-\d{2}([T ]|$)/.test(value);

const NUMBER_ID = "resource-detail-primary-identifier";

export function ShipmentDetail({
  id,
  core,
  latest,
  label,
  history,
  proof,
  contents,
}: {
  id: string;
  core: Core;
  latest: React.ReactNode;
  label: React.ReactNode;
  history: React.ReactNode;
  proof: React.ReactNode;
  contents: React.ReactNode;
}) {
  const t = useTranslations("portal.shipment");
  const format = useFormat();
  const statusOf = useShipmentStatus();
  const { can, href, scopeType, timeZone } = usePortal();
  const search = useSearchParams().toString();
  const { shipment, names, recipient, to, from, changes, staffChanges } = core;
  const tracking = text(shipment.tracking_number);
  const status = statusOf(shipment.status);
  const late = isLate(
    shipment,
    new Date().toLocaleDateString("en-CA", { timeZone }),
  );
  const canAsk = changes?.request_types.some((type) => type.allowed) ?? false;
  const pending =
    changes?.requests.filter(
      (request) =>
        request.state === "pending_review" || request.state === "apply_failed",
    ) ?? [];
  const changeHref = href(
    `/resources/shipments/change?id=${encodeURIComponent(id)}`,
  );

  const promised =
    format.window(shipment.promised_window_start_at, shipment.promised_window_end_at) ||
    format.day(shipment.promised_delivery_date);
  const expected =
    format.window(
      shipment.estimated_window_start_at,
      shipment.estimated_window_end_at,
    ) || format.day(shipment.estimated_delivery_date);
  const address = (row: Record<string, unknown> | null, city?: unknown) =>
    text(row?.raw_input) ||
    [
      row?.normalized_line1,
      row?.normalized_line2,
      row?.district,
      row?.city ?? city,
      row?.postal_code,
    ]
      .map(text)
      .filter(Boolean)
      .join(t("comma"));
  const service = text(shipment.service_type);
  const word = (value: string) => value.replace(/_/g, " ");
  const fieldLabel = (key: string) =>
    t.has(`fields.${key}`)
      ? t(`fields.${key}`)
      : (core.fieldLabels[key] ?? word(key));
  const plain = (value: unknown) => {
    if (isTime(value))
      return String(value).length > 10
        ? format.dateTime(value)
        : format.date(value);
    if (typeof value === "boolean") return t(value ? "yes" : "no");
    return typeof value === "object"
      ? JSON.stringify(value)
      : word(String(value));
  };
  const rest = Object.entries(shipment).filter(
    ([key, value]) =>
      !PLACED.has(key) && value !== null && value !== undefined && value !== "",
  );
  const technical = rest.filter(
    ([key, value]) => isId(key) || typeof value === "object",
  );
  const others = rest.filter(
    ([key, value]) => !isId(key) && typeof value !== "object",
  );
  const phone = text(recipient?.phone_number);

  const facts = [
    { label: t("recipient"), value: names.recipient },
    {
      label: t("phone"),
      value: phone ? (
        <a
          className="-my-3 inline-flex min-h-[44px] min-w-[24px] items-center rounded text-ui-accent underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent md:my-0 md:min-h-[24px]"
          href={`tel:${phone}`}
          dir="ltr"
        >
          {phone}
        </a>
      ) : (
        ""
      ),
      mono: true,
    },
    { label: t("address"), value: address(to, shipment.destination_city) },
    { label: t("directions"), value: text(to?.additional_directions) },
    {
      label: t("due"),
      value: promised ? (
        <span className={cn(late && "font-medium text-ui-danger")}>
          {promised}
          {late ? ` (${t("late")})` : ""}
        </span>
      ) : (
        ""
      ),
    },
    { label: t("expected"), value: promised ? "" : expected },
    { label: t("deliveredAt"), value: format.dateTime(shipment.delivered_at) },
    {
      label: t("cash"),
      value: format.money(shipment.cod_amount, shipment.cod_currency),
    },
    { label: t("instructions"), value: text(shipment.special_instructions) },
  ];
  const more = [
    {
      label: t("service"),
      value: t.has(`services.${service}`)
        ? t(`services.${service}`)
        : word(service),
    },
    { label: t("boxCount"), value: format.number(shipment.box_count) },
    {
      label: t("reference"),
      value: text(shipment.client_reference_number),
      mono: true,
    },
    {
      label: t("carrierReference"),
      value: text(shipment.carrier_reference_number),
      mono: true,
    },
    { label: t("sender"), value: scopeType === "sender" ? "" : names.sender },
    { label: t("client"), value: scopeType === "sender" ? "" : names.client },
    { label: t("from"), value: address(from) },
    { label: t("createdAt"), value: format.dateTime(shipment.created_at) },
    ...others.map(([key, value]) => ({
      label: fieldLabel(key),
      value: plain(value),
    })),
  ];

  return (
    <Screen data-testid="portal-resource-ready">
      <PageHead
        back={{
          href: href(`/resources/shipments${listSearch(search)}`),
          label: t("back"),
        }}
        title={
          <bdi
            className="relative z-[1] inline-block max-w-full align-top"
            data-evidence-mask="record-id"
            data-testid={names.recipient ? undefined : NUMBER_ID}
          >
            {names.recipient || tracking || t("title")}
          </bdi>
        }
        sub={
          tracking ? (
            <span className="flex flex-wrap items-center gap-x-1">
              {names.recipient ? (
                <bdi
                  className="font-mono"
                  data-evidence-mask="record-id"
                  data-testid={NUMBER_ID}
                >
                  {tracking}
                </bdi>
              ) : null}
              <CopyTracking base={core.trackingBase} tracking={tracking} />
            </span>
          ) : null
        }
        status={
          <span data-testid="portal-resource-detail-status">
            <Chip tone={status.tone}>{status.label}</Chip>
          </span>
        }
        actions={
          <>
            <Neighbours id={id} search={search} />
            {label}
            {canAskSupport(scopeType, can) ? (
              <ActionLink
                href={href(`${REQUESTS}/new?shipment=${encodeURIComponent(id)}`)}
                icon="message"
                data-testid="portal-shipment-report-problem"
              >
                {t("report")}
              </ActionLink>
            ) : null}
            {canAsk ? (
              <ActionLink
                href={changeHref}
                kind="main"
                icon="edit"
                data-testid="portal-shipment-request-change"
              >
                {t("ask")}
              </ActionLink>
            ) : null}
          </>
        }
      />
      {core.partial ? (
        <Notice role="alert" tone="warning">
          {t("partial")}
        </Notice>
      ) : null}
      {pending.length ? (
        <Notice
          tone="info"
          icon="clock"
          actions={
            canAsk ? null : (
              <ActionLink size="sm" href={changeHref}>
                {t("seeRequest")}
              </ActionLink>
            )
          }
        >
          {t("requestWaiting")}
        </Notice>
      ) : null}
      <Card>
        <div className="flex flex-col gap-4">
          {latest}
          <Progress status={shipment.status} />
        </div>
      </Card>
      <Split
        main={
          <>
            <Card
              title={t("delivery")}
              data-testid="portal-resource-detail"
              data-evidence-mask="record-id"
            >
              <Facts items={facts.filter((item) => item.value)} />
            </Card>
            {proof}
            <Card title={t("shipment")} data-evidence-mask="record-id">
              <Facts items={more.filter((item) => item.value)} />
            </Card>
            {contents}
          </>
        }
        side={
          <>
            {staffChanges.length ? (
              <StaffChanges
                id={id}
                changes={staffChanges}
                status={status.label}
              />
            ) : null}
            {changes?.requests.length ? (
              <Requests requests={changes.requests} />
            ) : null}
            {history}
            {technical.length ? (
              <div data-evidence-mask="record-id">
                <Technical label={t("technical")}>
                  <dl className="divide-y divide-ui-border/60">
                    {technical.map(([key, value]) => (
                      <div key={key} className="py-2">
                        <dt className="text-ui-subtle">{fieldLabel(key)}</dt>
                        <dd className="break-all font-mono text-[13px]">
                          <bdi>
                            {typeof value === "object"
                              ? JSON.stringify(value)
                              : String(value)}
                          </bdi>
                        </dd>
                      </div>
                    ))}
                  </dl>
                </Technical>
              </div>
            ) : null}
          </>
        }
      />
    </Screen>
  );
}

/** Four plain steps. A shipment that was cancelled or lost has no next step, so no line is drawn. */
function Progress({ status }: { status: unknown }) {
  const t = useTranslations("portal.shipment");
  const step = progressStep(status);
  if (step === null) return null;
  return (
    <ol
      className="grid grid-cols-4 gap-1.5"
      aria-label={t("progress")}
      data-testid="portal-resource-summary-status-stepper"
    >
      {STEPS.map((key, index) => (
        <li
          key={key}
          aria-current={index === step ? "step" : undefined}
          className={cn(
            "border-t-4 pt-1.5 text-[13px]",
            index <= step
              ? "border-ui-accent"
              : "border-ui-border-strong text-ui-subtle",
            index === step && "font-semibold",
          )}
        >
          {t(`steps.${key}`)}
          <span className="sr-only">
            {" "}
            {t(
              index < step
                ? "stepDone"
                : index === step
                  ? "stepNow"
                  : "stepNext",
            )}
          </span>
        </li>
      ))}
    </ol>
  );
}

/** The shipment before and after this one in the list the person came from, across its pages. */
function Neighbours({ id, search }: { id: string; search: string }) {
  const t = useTranslations("portal.shipment");
  const { href, timeZone } = usePortal();
  const read = listRead(
    search,
    new Date().toLocaleDateString("en-CA", { timeZone }),
  );
  const usePage = (page: number, enabled: boolean) =>
    useQuery({
      queryKey: [
        "portal-list",
        shipmentList.resource,
        read.filters,
        read.sort,
        page,
        shipmentList.pageSize,
      ],
      enabled: enabled && page > 0,
      queryFn: () =>
        createUiClient().listResource(
          shipmentList.resource,
          read.filters,
          shipmentList.pageSize,
          (page - 1) * shipmentList.pageSize,
          read.sort,
        ),
    }).data;
  const current = usePage(read.page, true);
  const items = current?.items ?? [];
  const index = items.findIndex((row) => row.id === id);
  const more = (current?.total ?? 0) > read.page * shipmentList.pageSize;
  const before = usePage(read.page - 1, index === 0);
  const after = usePage(
    read.page + 1,
    index >= 0 && index === items.length - 1 && more,
  );
  if (index < 0) return null;
  const previous =
    index > 0
      ? { row: items[index - 1], page: read.page }
      : { row: before?.items.at(-1), page: read.page - 1 };
  const next =
    index < items.length - 1
      ? { row: items[index + 1], page: read.page }
      : { row: after?.items[0], page: read.page + 1 };
  const step = (target: typeof next, name: string, up: boolean) => {
    const className = cn(
      buttonClasses("quiet"),
      "w-11 px-0 md:w-10 max-md:flex-none",
    );
    return target.row ? (
      <Link
        className={className}
        aria-label={name}
        title={name}
        href={href(
          `/resources/shipments${detailSearch(search, String(target.row.id), target.page)}`,
        )}
      >
        <Icon
          name="chevronDown"
          size={18}
          className={up ? "rotate-180" : undefined}
        />
      </Link>
    ) : (
      <span aria-hidden className={cn(className, "opacity-40")}>
        <Icon
          name="chevronDown"
          size={18}
          className={up ? "rotate-180" : undefined}
        />
      </span>
    );
  };
  return (
    <nav aria-label={t("neighbours")} className="flex max-md:hidden">
      {step(previous, t("previous"), true)}
      {step(next, t("next"), false)}
    </nav>
  );
}

function CopyTracking({
  base,
  tracking,
}: {
  base: string | null;
  tracking: string;
}) {
  const t = useTranslations("portal.shipment");
  const [state, setState] = React.useState<"idle" | "done" | "failed">("idle");
  React.useEffect(() => {
    if (state !== "done") return;
    const timer = window.setTimeout(() => setState("idle"), 2500);
    return () => window.clearTimeout(timer);
  }, [state]);
  const copy = async () => {
    let value = tracking;
    if (base) {
      const url = new URL(base);
      url.searchParams.set("reference", tracking);
      value = url.href;
    }
    try {
      await navigator.clipboard.writeText(value);
      setState("done");
    } catch {
      setState("failed");
    }
  };
  return (
    <>
      <ActionButton
        kind="quiet"
        size="sm"
        icon={state === "done" ? "check" : "copy"}
        onClick={() => void copy()}
        className="-my-2.5 px-2 text-[13px] font-medium text-ui-accent md:-my-1.5"
        data-testid="portal-shipment-copy-tracking"
      >
        {state === "done" ? t("copied") : t(base ? "copyLink" : "copyNumber")}
      </ActionButton>
      <span
        role="status"
        className={
          state === "failed" ? "text-[13px] text-ui-danger" : "sr-only"
        }
      >
        {state === "failed"
          ? t("copyFailed")
          : state === "done"
            ? t("copied")
            : ""}
      </span>
    </>
  );
}

/** What staff may change now. A change this shipment's status blocks stays visible with the reason. */
function StaffChanges({
  id,
  changes,
  status,
}: {
  id: string;
  changes: StaffChange[];
  status: string;
}) {
  const t = useTranslations("portal.shipment");
  const { href } = usePortal();
  const open = changes.filter((change) => change.allowed);
  const blocked = changes.filter((change) => !change.allowed);
  return (
    <Card title={t("change")} data-testid="portal-shipment-changes">
      {open.length ? (
        <>
          <p className="mb-3 text-ui-muted">
            {open.map((change) => t(`changes.${change.key}`)).join(t("comma"))}
          </p>
          <ActionLink
            href={href(
              `/operations/shipment-amend-cancel?shipment_id=${encodeURIComponent(id)}`,
            )}
            icon="edit"
          >
            {t("changeOpen")}
          </ActionLink>
        </>
      ) : blocked.some((change) => change.reason === "routeFrozen") ? (
        <p className="text-ui-muted">{t("changeRouteFrozen")}</p>
      ) : (
        <p className="text-ui-muted">{t("changeNone", { status })}</p>
      )}
      {open.length && blocked.length ? (
        <ul className="mt-3 text-[13px] text-ui-subtle">
          {[...new Set(blocked.map((change) => change.reason))].map(
            (reason) => (
              <li key={reason}>
                {blocked
                  .filter((change) => change.reason === reason)
                  .map((change) => t(`changes.${change.key}`))
                  .join(t("comma"))}
                {": "}
                {t(
                  reason === "routeFrozen"
                    ? "blockedRouteFrozen"
                    : reason === "window"
                      ? "blockedWindow"
                      : reason === "status"
                        ? "blockedStatus"
                        : "blocked",
                  { status },
                )}
              </li>
            ),
          )}
        </ul>
      ) : null}
    </Card>
  );
}

function Requests({
  requests,
}: {
  requests: NonNullable<Core["changes"]>["requests"];
}) {
  const t = useTranslations("portal.shipment");
  const format = useFormat();
  const named = (group: string, value: string) =>
    t.has(`${group}.${value}`)
      ? t(`${group}.${value}`)
      : value.replace(/_/g, " ");
  return (
    <Card title={t("requests")} data-testid="portal-shipment-requests">
      <ul className="divide-y divide-ui-border/60">
        {requests.slice(0, 5).map((request) => (
          <li
            key={request.support_case_id}
            className="py-2 first:pt-0 last:pb-0"
          >
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 font-medium">
                {named("requestTypes", request.request_type)}
              </span>
              <Chip
                tone={
                  request.state === "applied"
                    ? "success"
                    : request.state === "rejected"
                      ? "danger"
                      : "warning"
                }
              >
                {named("requestStates", request.state)}
              </Chip>
            </div>
            {request.decision_reason ? (
              <p className="text-ui-muted">
                <bdi>{request.decision_reason}</bdi>
              </p>
            ) : null}
            <bdi className="text-[13px] text-ui-subtle">
              {format.dateTime(request.created_at)}
            </bdi>
          </li>
        ))}
      </ul>
    </Card>
  );
}
