"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { formatUiError } from "@masarx/ui/client";
import { ActionButton, ActionLink, Card, Chip, Icon, PageHead, Screen } from "../../_kit";
import { useFormat, usePortal } from "../../_kit/client";
import { canAskSupport, REQUESTS } from "../requests/_parts/requests";
import { CONTACT_KINDS, contactHref } from "../../_kit/support-contacts";

type Answer = { key: string; links: { to: string; label: string }[]; when: boolean };

/** How to do the everyday things, each with the screen that does it, then what is still open. */
export function Support({ signedIn }: { signedIn: boolean }) {
  const t = useTranslations("portal.support");
  const { can, href, scopeType } = usePortal();
  const reads = !signedIn || can("shipments.read");
  const asks = !signedIn || ((scopeType === "client" || scopeType === "sender") && can("customer_shipment_changes.request"));
  const staff = signedIn && can("shipments.write");
  const creates = !signedIn || can("shipments.create") || can("shipments.write");

  const answers: Answer[] = [
    { key: "signIn", when: !signedIn, links: [] },
    { key: "track", when: reads, links: [{ to: "/tracking", label: "track" }] },
    { key: "change", when: asks, links: [{ to: "/resources/shipments", label: "shipments" }] },
    { key: "changeStaff", when: staff, links: [{ to: "/resources/shipments", label: "shipments" }] },
    { key: "review", when: signedIn && can("manual_review.resolve"), links: [{ to: "/operations/customer-shipment-changes?view=review", label: "changes" }] },
    { key: "cancel", when: asks, links: [] },
    { key: "failed", when: reads, links: [{ to: "/resources/shipments?view=trouble", label: "trouble" }] },
    { key: "proof", when: reads, links: [{ to: "/resources/shipments?view=delivered", label: "delivered" }] },
    { key: "labels", when: !signedIn || can("labels.read"), links: [{ to: "/labels", label: "labels" }] },
    {
      key: "create",
      when: creates,
      links: [
        { to: "/resources/shipments/new", label: "create" },
        { to: "/imports/new", label: "upload" },
      ],
    },
  ];

  return (
    <Screen narrow data-testid="portal-help-ready">
      <PageHead
        title={t("title")}
        actions={
          signedIn ? (
            <>
              {can("system.write") ? <ActionLink href={href("/settings/request?category=support_policy")} icon="edit">{t("contact.edit")}</ActionLink> : null}
              {can("support.read") ? <ActionLink href={href(REQUESTS)} data-testid="portal-help-requests">{t("yourRequests")}</ActionLink> : null}
              {canAskSupport(scopeType, can) ? <ActionLink href={href(`${REQUESTS}/new`)} kind="main" icon="plus" data-testid="portal-help-request-new">{t("newRequest")}</ActionLink> : null}
            </>
          ) : <ActionLink href={href("/")} kind="main" icon="user">{t("signIn")}</ActionLink>
        }
      />
      {signedIn ? <Contacts /> : null}
      {signedIn && can("shipments.read") ? <OpenRequests canAsk={asks} canReview={can("manual_review.resolve")} /> : null}
      <Card title={t("answers")} flush data-testid="portal-help-answers">
        <div className="divide-y divide-ui-border/60 border-t border-ui-border/60">
          {answers.filter((entry) => entry.when).map((entry) => (
            <details key={entry.key} className="group">
              <summary className="flex min-h-[48px] cursor-pointer list-none items-center gap-3 px-4 font-medium hover:bg-ui-highlight/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ui-accent [&::-webkit-details-marker]:hidden">
                <span className="min-w-0 flex-1">{t(`questions.${entry.key}`)}</span>
                <Icon name="chevronDown" className="text-ui-subtle transition-transform group-open:rotate-180 motion-reduce:transition-none" />
              </summary>
              <div className="flex flex-col items-start gap-3 px-4 pb-4">
                <p className="text-ui-muted">{t(`texts.${entry.key}`)}</p>
                {entry.links.length ? (
                  <div className="flex flex-wrap gap-2">
                    {entry.links.map((link) => <ActionLink key={link.to} size="sm" href={href(link.to)}>{t(`links.${link.label}`)}</ActionLink>)}
                  </div>
                ) : null}
              </div>
            </details>
          ))}
        </div>
      </Card>
    </Screen>
  );
}

const CONTACT_ICONS = { whatsapp: "chat", phone: "phone", email: "mail" } as const;

/** Ways to reach a person. Nothing shows until the organization has set one, or when they cannot be read. */
function Contacts() {
  const t = useTranslations("portal.support.contact");
  const { data } = useQuery({
    queryKey: ["portal-support-contacts"],
    queryFn: async () => (await createUiClient().rpc<Record<string, unknown> | null>("ui_support_contacts_v1")) ?? {},
  });
  const contacts = CONTACT_KINDS.flatMap((kind) => {
    const link = contactHref(kind, data?.[kind]);
    return link ? [{ kind, link, text: String(data?.[kind]).trim() }] : [];
  });
  if (!contacts.length) return null;
  return (
    <Card title={t("title")} flush data-testid="portal-help-contacts">
      <ul className="divide-y divide-ui-border/60 border-t border-ui-border/60">
        {contacts.map(({ kind, link, text }) => (
          <li key={kind}>
            <a
              href={link}
              {...(kind === "whatsapp" ? { target: "_blank", rel: "noopener noreferrer" } : {})}
              className="flex min-h-[48px] items-center gap-3 px-4 py-2.5 text-ui-ink no-underline hover:bg-ui-highlight/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ui-accent"
            >
              <Icon name={CONTACT_ICONS[kind]} className="text-ui-subtle" />
              <span className="min-w-0 flex-1 font-medium">{t(kind)}</span>
              <bdi dir="ltr" className="min-w-0 break-all text-ui-muted">{text}</bdi>
            </a>
          </li>
        ))}
      </ul>
    </Card>
  );
}

const SHOWN = 5;

function OpenRequests({ canAsk, canReview }: { canAsk: boolean; canReview: boolean }) {
  const t = useTranslations("portal.support.open");
  const kit = useTranslations("portal.kit.list");
  const { href } = usePortal();
  const format = useFormat();
  const open = useQuery({
    queryKey: ["portal-support-open"],
    queryFn: () =>
      createUiClient().listResource(
        "customer_shipment_changes",
        {
          type: "group",
          op: "and",
          rules: [
            { type: "rule", key: "request_source", op: "eq", value: "public_tracking" },
            { type: "rule", key: "status", op: "eq", value: "open" },
          ],
        },
        SHOWN,
        0,
        { key: "created_at", direction: "desc" }
      ),
  });
  const rows = (open.data?.items ?? []) as Record<string, unknown>[];
  const total = open.data?.total ?? rows.length;
  const to = (row: Record<string, unknown>) =>
    canReview
      ? `/operations/customer-shipment-changes?id=${encodeURIComponent(String(row.id))}`
      : `/resources/shipments${canAsk ? "/change" : ""}?id=${encodeURIComponent(String(row.resource_id ?? ""))}`;

  return (
    <Card title={t("title")} flush data-testid="portal-help-open-requests">
      {open.isPending ? (
        <div role="status" aria-label={kit("loading")} className="mx-4 mb-4 h-14 rounded-lg bg-ui-highlight motion-safe:animate-pulse" />
      ) : open.error ? (
        <div className="flex flex-wrap items-center gap-3 px-4 pb-4">
          <p role="alert" className="min-w-0 flex-1">{formatUiError(open.error, t("failed"))}</p>
          <ActionButton size="sm" icon="refresh" onClick={() => void open.refetch()}>{kit("retry")}</ActionButton>
        </div>
      ) : rows.length ? (
        <>
          <ul className="divide-y divide-ui-border/60 border-t border-ui-border/60">
            {rows.map((row) => {
              const type = String(row.request_type_key ?? "");
              return (
                <li key={String(row.id)}>
                  <Link href={href(to(row))} className="flex min-h-[56px] items-center gap-3 px-4 py-2.5 text-ui-ink no-underline hover:bg-ui-highlight/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ui-accent">
                    <span className="min-w-0 flex-1">
                      <span className="block font-medium">{t.has(`types.${type}`) ? t(`types.${type}`) : type.replace(/_/g, " ")}</span>
                      <span className="block text-[13px] text-ui-subtle"><bdi className="font-mono">{String(row.tracking_number ?? "")}</bdi> · <bdi>{format.dateTime(row.created_at)}</bdi></span>
                    </span>
                    <Chip tone="info">{t("checking")}</Chip>
                    <Icon name="chevronEnd" className="text-ui-subtle" />
                  </Link>
                </li>
              );
            })}
          </ul>
          {total > rows.length ? (
            <p className="border-t border-ui-border/60 px-4 py-3 text-ui-muted">
              {canReview ? <Link className="font-semibold text-ui-accent underline" href={href("/operations/customer-shipment-changes?view=review")}>{t("all", { count: total })}</Link> : t("more", { count: total - rows.length })}
            </p>
          ) : null}
        </>
      ) : (
        <p className="px-4 pb-4 text-ui-muted">{t("none")}</p>
      )}
    </Card>
  );
}
