"use client";

import * as React from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { cn } from "@masarx/ui/client";
import {
  ActionButton,
  ActionLink,
  Blank,
  Card,
  Chip,
  Facts,
  Field,
  fieldClasses,
  Notice,
  PageHead,
  Screen,
  Split,
  Technical,
} from "../../_kit";
import { useFormat, usePortal } from "../../_kit/client";
import { ActionDialog } from "./dialog";
import { AudienceFields, useAllowedVisibility, type Audience } from "./fields";
import { joinFacts } from "../_partner/records";
import { OfferDialog } from "./offer-dialog";
import {
  accepted,
  amountOf,
  ENDED,
  isUuid,
  LIVE_OFFER,
  LOST_AWARD,
  lowestOfferId,
  OPEN,
  rec,
  recs,
  str,
  timeline,
  type Rec,
  type Visibility,
} from "./records";
import {
  useCatalog,
  useNames,
  useWords,
  useWorkspace,
  workspaceKey,
} from "./words";

const TEST_ID = "portal-marketplace-request-workspace";
const TABS = ["offers", "work", "disputes", "history"] as const;
type Tab = (typeof TABS)[number];
type StateChange = "close" | "discard" | "reopen";
type Dialog =
  | { mode: "award" | "counter"; offer: Rec }
  | { mode: "post" | "audience" | StateChange }
  | null;

export function RequestScreen({ id }: { id: string }) {
  const t = useTranslations("portal.marketplace");
  const { can, href } = usePortal();
  const words = useWords();
  const workspace = useWorkspace(id);
  const back = {
    href: href("/marketplace/requests"),
    label: t("requests.title"),
  };
  const plain = (children: React.ReactNode, action?: React.ReactNode) => (
    <Screen data-testid={`${TEST_ID}-ready`}>
      <PageHead title={t("request.title")} back={back} />
      <Card>
        <Blank action={action}>{children}</Blank>
      </Card>
    </Screen>
  );
  if (!can("marketplace_requests.read")) return plain(t("notAllowed"));
  const toList = (
    <ActionLink href={back.href} data-testid={`${TEST_ID}-unavailable-back`}>
      {t("request.back")}
    </ActionLink>
  );
  if (!isUuid(id)) return plain(t("request.notFound"), toList);
  if (workspace.isPending)
    return plain(
      <p role="status" aria-busy>
        {t("loading")}
      </p>,
    );
  if (workspace.isError && !workspace.data) {
    return plain(
      <p role="alert">{words.error(workspace.error, t("request.failed"))}</p>,
      <ActionButton icon="refresh" onClick={() => void workspace.refetch()}>
        {t("retry")}
      </ActionButton>,
    );
  }
  if (workspace.data?.ok === false || !str(rec(workspace.data?.request).id))
    return plain(t("request.notFound"), toList);
  return <Workspace id={id} data={workspace.data!} back={back} />;
}

function Workspace({
  id,
  data,
  back,
}: {
  id: string;
  data: Rec;
  back: { href: string; label: string };
}) {
  const t = useTranslations("portal.marketplace");
  const { can, href, organization } = usePortal();
  const format = useFormat();
  const words = useWords();
  const queries = useQueryClient();
  const { fieldTitle } = useCatalog();
  const { load, name: listed } = useNames("marketplace_participants");
  // The workspace names the companies on both sides; the partner list only names approved partners.
  const name = (organizationId: unknown) =>
    str(rec(data.organization_names)[str(organizationId)]) ||
    listed(organizationId);
  const [dialog, setDialog] = React.useState<Dialog>(null);
  const [done, setDone] = React.useState("");
  const [tab, setTab] = React.useState<Tab>("offers");

  const request = rec(data.request);
  const offers = recs(data.offers);
  const awards = recs(data.awards);
  const contracts = recs(data.contracts);
  const work = recs(data.work_packages);
  const disputes = recs(data.disputes);
  const pool = React.useMemo(
    () =>
      recs(data.private_pool_memberships)
        .map((entry) => str(entry.supplier_organization_id))
        .filter(Boolean),
    [data],
  );
  React.useEffect(() => {
    load([
      rec(data.request).requester_organization_id,
      ...pool,
      ...[data.offers, data.contracts, data.work_packages].flatMap((list) =>
        recs(list).map((row) => row.supplier_organization_id),
      ),
      ...recs(data.disputes).map((row) => row.opened_by_organization_id),
    ]);
  }, [data, load, pool]);

  const status = str(request.status);
  const mine = str(request.requester_organization_id) === organization?.id;
  const open = OPEN.includes(status);
  const write = mine && can("marketplace_requests.write");
  const canAward = mine && open && can("marketplace_awards.write");
  const canCounter = write && open;
  const partner = (row: Rec) =>
    name(row.supplier_organization_id) || t("offers.unnamed");
  const kindRow = rec(data.request_kind);
  const kindKey = str(request.request_kind_key);
  const visibility = (str(request.release_state) ||
    "private_pool") as Visibility;
  const ownOffer = offers.find(
    (offer) => str(offer.supplier_organization_id) === organization?.id,
  );
  const awarded = awards.find((award) => award.status === "pending_acceptance");
  const awardedContract = contracts.find(
    (contract) => contract.award_id === awarded?.id,
  );

  // Only the company that asked reads which offer won; a partner sees it from its own award.
  const isWinner = (offer: Rec) =>
    offer.id === request.awarded_offer_id ||
    awards.some(
      (award) =>
        award.offer_id === offer.id && !LOST_AWARD.includes(str(award.status)),
    );
  const lowest = lowestOfferId(offers);
  const rank = (offer: Rec) =>
    isWinner(offer)
      ? 0
      : LIVE_OFFER.includes(str(offer.status)) || offer.status === "accepted"
        ? 1
        : 2;
  const ordered = [...offers].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      (lowest ? (amountOf(a) ?? Infinity) - (amountOf(b) ?? Infinity) : 0),
  );
  const firstLive = ordered.find((offer) =>
    LIVE_OFFER.includes(str(offer.status)),
  )?.id;
  // Every card shows the same rows in the same order, so offers compare across.
  const termRows = [
    ...new Set(offers.flatMap((offer) => Object.keys(rec(offer.terms)))),
  ].filter(
    (key) =>
      key !== "currency" &&
      offers.some((offer) => words.value(rec(offer.terms)[key])),
  );

  const refresh = () => {
    void queries.invalidateQueries({ queryKey: workspaceKey(id) });
    void queries.invalidateQueries({ queryKey: ["portal-list"] });
  };
  const finish = (message: string) => {
    setDialog(null);
    setDone(message);
    refresh();
  };

  const details = Object.entries(rec(request.request_details)).map(
    ([key, value]) => ({
      key,
      label: words.field(key, fieldTitle(kindKey, key)),
      value: words.value(value),
      nested: value,
    }),
  );
  const hidden = details.filter(
    (entry) =>
      !entry.value &&
      entry.nested &&
      typeof entry.nested === "object" &&
      Object.keys(entry.nested).length,
  );
  const left = words.timeLeft(request.expires_at);
  const counts: Record<Tab, number> = {
    offers: offers.length,
    work: contracts.length + work.length,
    disputes: disputes.length,
    history: 0,
  };
  const chip = words.status("request", status);

  let main: React.ReactNode = null;
  if (write && status === "draft")
    main = (
      <ActionButton
        kind="main"
        icon="send"
        onClick={() => setDialog({ mode: "post" })}
        data-testid={`${TEST_ID}-post-open`}
      >
        {t("create.post")}
      </ActionButton>
    );
  else if (write && ENDED.includes(status))
    main = (
      <ActionButton
        kind="main"
        icon="refresh"
        onClick={() => setDialog({ mode: "reopen" })}
      >
        {t("reopen.confirm")}
      </ActionButton>
    );
  else if (!mine && can("marketplace_offers.write")) {
    main = (
      <ActionLink kind="main" href={href("/marketplace/provider")}>
        {open && !ownOffer ? t("request.makeOffer") : t("request.myWork")}
      </ActionLink>
    );
  }

  const cards = (
    <>
      {!offers.length ? (
        <Card>
          <Blank>
            {mine
              ? t(status === "draft" ? "offers.draft" : "offers.empty")
              : t("offers.noneYours")}
          </Blank>
        </Card>
      ) : null}
      <ul className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(min(100%,290px),1fr))]">
        {ordered.map((offer) => {
          const offerId = str(offer.id);
          const live = LIVE_OFFER.includes(str(offer.status));
          const won = isWinner(offer);
          const offerChip = words.status(
            "offer",
            won && live ? "awarded" : offer.status,
          );
          const terms = rec(offer.terms);
          const skills = words.value(
            recs(offer.capabilities_snapshot).map(
              (entry) => entry.capability_key,
            ),
          );
          return (
            <li
              key={offerId}
              className={cn(
                "flex flex-col gap-3 rounded-2xl border bg-ui-surface p-4",
                won ? "border-ui-accent" : "border-ui-border",
              )}
            >
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="min-w-0 flex-1 break-words text-[15px] font-semibold">
                  <bdi>{partner(offer)}</bdi>
                </h2>
                {offerId === lowest && !won ? (
                  <Chip tone="success">{t("offers.lowest")}</Chip>
                ) : null}
                {offer.status !== "submitted" || !open ? (
                  <Chip tone={offerChip.tone}>{offerChip.label}</Chip>
                ) : null}
              </div>
              <p className="flex flex-wrap items-baseline gap-x-2">
                <bdi className="font-mono text-[22px] leading-tight tabular-nums">
                  {words.price(offer) || t("offers.noPrice")}
                </bdi>
                {words.per(offer) ? (
                  <span className="text-[13px] text-ui-subtle">
                    {words.per(offer)}
                  </span>
                ) : null}
              </p>
              {str(offer.message) ? (
                <p className="break-words text-ui-muted">
                  {offer.status === "countered"
                    ? `${t("offers.yourMessage")} `
                    : ""}
                  <bdi>{str(offer.message)}</bdi>
                </p>
              ) : null}
              <Facts
                className="flex-1 [&_dt]:w-24 md:[&_dt]:w-24"
                items={[
                  ...termRows.map((key) => ({
                    label: words.field(key),
                    value: words.value(terms[key]) || t("offers.notSaid"),
                  })),
                  ...(skills
                    ? [{ label: t("offers.skills"), value: skills }]
                    : []),
                  {
                    label: t("offers.sent"),
                    value: format.dateTime(offer.submitted_at),
                  },
                  ...(str(offer.expires_at)
                    ? [
                        {
                          label: t("offers.validUntil"),
                          value: format.dateTime(offer.expires_at),
                        },
                      ]
                    : []),
                ]}
              />
              {live && (canAward || canCounter) ? (
                <div className="flex gap-2 max-md:[&>*]:flex-1">
                  {canAward ? (
                    <ActionButton
                      kind={offerId === firstLive ? "main" : "line"}
                      onClick={() => setDialog({ mode: "award", offer })}
                      data-testid={`${TEST_ID}-award-${offerId}`}
                      aria-label={t("award.title", { partner: partner(offer) })}
                    >
                      {t("award.open")}
                    </ActionButton>
                  ) : null}
                  {canCounter ? (
                    <ActionButton
                      onClick={() => setDialog({ mode: "counter", offer })}
                      data-testid={`${TEST_ID}-counter-${offerId}`}
                      aria-label={t("counter.title", {
                        partner: partner(offer),
                      })}
                    >
                      {t("counter.open")}
                    </ActionButton>
                  ) : null}
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
    </>
  );

  const row = (
    key: string,
    group: "contract" | "work" | "dispute",
    value: unknown,
    title: React.ReactNode,
    note?: React.ReactNode,
    link?: string,
  ) => {
    const { label, tone } = words.status(group, value);
    return (
      <li key={key} className="flex flex-wrap items-center gap-3 px-4 py-3">
        <div className="min-w-0 flex-1 basis-48">
          <h3 className="break-words font-medium">
            <bdi>{title}</bdi>
          </h3>
          {note ? (
            <p className="mt-0.5 break-words text-[13px] text-ui-subtle">
              {note}
            </p>
          ) : null}
        </div>
        <Chip tone={tone}>{label}</Chip>
        {link && can("marketplace_contracts.read") ? (
          <ActionLink size="sm" href={href(`/marketplace/contracts/${link}`)}>
            {t("openContract")}
          </ActionLink>
        ) : null}
      </li>
    );
  };
  const list = (title: string, empty: string, rows: React.ReactNode[]) => (
    <Card flush title={title}>
      {rows.length ? (
        <ul className="divide-y divide-ui-border/70">{rows}</ul>
      ) : (
        <p className="px-4 pb-4 text-ui-muted">{empty}</p>
      )}
    </Card>
  );

  const panels: Record<Tab, () => React.ReactNode> = {
    offers: () => cards,
    work: () => (
      <>
        {list(
          t("request.contracts"),
          t("request.noContracts"),
          contracts.map((contract) =>
            row(
              str(contract.id),
              "contract",
              contract.status,
              partner(contract),
              format.dateTime(contract.created_at),
              str(contract.id),
            ),
          ),
        )}
        {list(
          t("work.title"),
          t("request.noWork"),
          work.map((item) =>
            row(
              str(item.id),
              "work",
              item.status,
              str(rec(item.summary).title) ||
                str(rec(item.summary).label) ||
                str(request.title),
              joinFacts(
                partner(item),
                format.dateTime(
                  item.completed_at || item.materialized_at || item.created_at,
                ),
              ),
            ),
          ),
        )}
      </>
    ),
    disputes: () =>
      list(
        t("request.tabs.disputes"),
        t("request.noDisputes"),
        disputes.map((dispute) =>
          row(
            str(dispute.id),
            "dispute",
            dispute.status,
            str(dispute.title) || t("request.untitledDispute"),
            <>
              {str(dispute.description) ? (
                <bdi className="block text-ui-muted">
                  {str(dispute.description)}
                </bdi>
              ) : null}
              {joinFacts(
                words.category(dispute.category),
                name(dispute.opened_by_organization_id),
                format.dateTime(dispute.created_at),
              )}
            </>,
            str(dispute.contract_id),
          ),
        ),
      ),
    history: () => (
      <Card>
        <ol className="flex flex-col gap-4">
          {timeline(data).map((entry, index) => (
            <li key={index} className="flex gap-3">
              <span
                aria-hidden
                className={cn(
                  "mt-1.5 h-2 w-2 shrink-0 rounded-full",
                  index ? "bg-ui-border-strong" : "bg-ui-accent",
                )}
              />
              <div className="min-w-0">
                <p className="break-words font-medium">
                  {t(`history.${entry.event}` as "history.created", {
                    partner: name(entry.partner) || t("offers.unnamed"),
                  })}
                </p>
                {entry.note ? (
                  <p className="break-words text-ui-muted">
                    <bdi>{entry.note}</bdi>
                  </p>
                ) : null}
                <time
                  dateTime={entry.at}
                  className="text-[13px] text-ui-subtle"
                >
                  {format.dateTime(entry.at)}
                </time>
              </div>
            </li>
          ))}
        </ol>
      </Card>
    ),
  };

  return (
    <Screen data-testid={`${TEST_ID}-ready`}>
      <PageHead
        title={<bdi>{str(request.title) || t("request.title")}</bdi>}
        back={back}
        status={<Chip tone={chip.tone}>{chip.label}</Chip>}
        actions={
          main || (write && (open || status === "draft")) ? (
            <>
              {write && (open || status === "draft") ? (
                <ActionButton
                  onClick={() =>
                    setDialog({
                      mode: status === "draft" ? "discard" : "close",
                    })
                  }
                  data-testid={`${TEST_ID}-close-open`}
                >
                  {t(status === "draft" ? "discard.confirm" : "close.confirm")}
                </ActionButton>
              ) : null}
              {main}
            </>
          ) : null
        }
      />
      <div aria-live="polite" className="empty:hidden">
        {awarded && mine ? (
          <Notice
            tone="success"
            icon="check"
            actions={
              str(awardedContract?.id) && can("marketplace_contracts.read") ? (
                <ActionLink
                  size="sm"
                  href={href(
                    `/marketplace/contracts/${str(awardedContract?.id)}`,
                  )}
                >
                  {t("openContract")}
                </ActionLink>
              ) : null
            }
          >
            {t("award.waiting", { partner: partner(awarded) })}
          </Notice>
        ) : done ? (
          <Notice tone="success" icon="check">
            {done}
          </Notice>
        ) : null}
      </div>
      <Split
        main={
          <>
            <Tabs tab={tab} counts={counts} onChange={setTab} />
            <div
              role="tabpanel"
              id={`${TEST_ID}-panel`}
              aria-labelledby={`${TEST_ID}-tab-${tab}`}
              className="flex flex-col gap-4"
            >
              {panels[tab]()}
            </div>
          </>
        }
        side={
          <>
            <Card title={t("request.title")}>
              {str(request.summary) ? (
                <p className="mb-2 whitespace-pre-line break-words">
                  <bdi>{str(request.summary)}</bdi>
                </p>
              ) : null}
              <Facts
                items={[
                  {
                    label: t("columns.work"),
                    value: words.kind(kindKey, kindRow.label),
                  },
                  {
                    label: t("columns.from"),
                    value: mine ? "" : name(request.requester_organization_id),
                  },
                  ...details,
                  {
                    label: t("columns.posted"),
                    value: format.dateTime(request.published_at),
                  },
                  open && left
                    ? {
                        label: t("columns.closes"),
                        value: (
                          <>
                            {left}{" "}
                            <span className="text-ui-subtle">
                              ({format.dateTime(request.expires_at)})
                            </span>
                          </>
                        ),
                      }
                    : {
                        label:
                          open || status === "draft"
                            ? t("request.offersClose")
                            : t("requests.closed"),
                        value: format.dateTime(
                          open || status === "draft"
                            ? request.expires_at
                            : request.closed_at,
                        ),
                      },
                ].filter((item) => item.value)}
              />
            </Card>
            {mine ? (
              <Card
                title={t("audience.title")}
                actions={
                  write && open ? (
                    <ActionButton
                      size="sm"
                      kind="quiet"
                      onClick={() => setDialog({ mode: "audience" })}
                      data-testid={`${TEST_ID}-release-open`}
                    >
                      {t("change")}
                    </ActionButton>
                  ) : null
                }
              >
                <p className="font-medium">{t(`audience.${visibility}`)}</p>
                {visibility === "private_pool" ? (
                  <p className="mt-1 break-words text-ui-muted">
                    {pool.length
                      ? words.value(
                          pool.map(
                            (entry) => name(entry) || t("offers.unnamed"),
                          ),
                        )
                      : t("audience.nobody")}
                  </p>
                ) : null}
              </Card>
            ) : null}
            <Technical label={t("technical")}>
              <Facts
                items={[
                  { label: "ID", value: id, mono: true },
                  ...hidden.map((entry) => ({
                    label: entry.label,
                    value: JSON.stringify(entry.nested),
                    mono: true,
                  })),
                ]}
              />
            </Technical>
          </>
        }
      />
      {dialog?.mode === "award" || dialog?.mode === "counter" ? (
        <OfferDialog
          key={`${dialog.mode}-${str(dialog.offer.id)}`}
          mode={dialog.mode}
          offer={dialog.offer}
          partner={partner(dialog.offer)}
          requestId={id}
          onClose={() => setDialog(null)}
          onStale={refresh}
          onDone={() =>
            finish(
              dialog.mode === "counter"
                ? t("counter.done", { partner: partner(dialog.offer) })
                : "",
            )
          }
        />
      ) : null}
      {dialog?.mode === "post" || dialog?.mode === "audience" ? (
        <AudienceDialog
          id={id}
          posting={dialog.mode === "post"}
          kindKey={kindKey}
          current={{ visibility, partners: pool }}
          updatedAt={str(request.updated_at)}
          onClose={() => setDialog(null)}
          onChanged={refresh}
          onDone={() =>
            finish(
              t(
                dialog.mode === "post" ? "audience.posted" : "audience.changed",
              ),
            )
          }
        />
      ) : null}
      {dialog?.mode === "close" ||
      dialog?.mode === "discard" ||
      dialog?.mode === "reopen" ? (
        <StateDialog
          id={id}
          mode={dialog.mode}
          onClose={() => setDialog(null)}
          onDone={() => finish(t(`${dialog.mode}.done`))}
        />
      ) : null}
    </Screen>
  );
}

function Tabs({
  tab,
  counts,
  onChange,
}: {
  tab: Tab;
  counts: Record<Tab, number>;
  onChange: (tab: Tab) => void;
}) {
  const t = useTranslations("portal.marketplace");
  const move = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const forward =
      getComputedStyle(event.currentTarget).direction === "rtl"
        ? "ArrowLeft"
        : "ArrowRight";
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const next =
      TABS[
        (TABS.indexOf(tab) + (event.key === forward ? 1 : TABS.length - 1)) %
          TABS.length
      ]!;
    onChange(next);
    document.getElementById(`${TEST_ID}-tab-${next}`)?.focus();
  };
  return (
    <div
      role="tablist"
      aria-label={t("request.sections")}
      onKeyDown={move}
      className="flex overflow-x-auto border-b border-ui-border"
    >
      {TABS.map((key) => (
        <button
          key={key}
          id={`${TEST_ID}-tab-${key}`}
          type="button"
          role="tab"
          aria-selected={key === tab}
          aria-controls={key === tab ? `${TEST_ID}-panel` : undefined}
          tabIndex={key === tab ? 0 : -1}
          onClick={() => onChange(key)}
          className={cn(
            "min-h-[44px] shrink-0 whitespace-nowrap border-b-2 px-3 font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ui-accent md:min-h-[40px]",
            key === tab
              ? "border-ui-accent text-ui-ink"
              : "border-transparent text-ui-muted hover:text-ui-ink",
          )}
        >
          {t(`request.tabs.${key}`)}
          {counts[key] ? (
            <span className="ms-1.5 font-mono text-xs text-ui-subtle">
              {counts[key]}
            </span>
          ) : null}
        </button>
      ))}
    </div>
  );
}

/** Posts a draft, or changes who sees a posted request. */
function AudienceDialog({
  id,
  posting,
  kindKey,
  current,
  updatedAt,
  onClose,
  onChanged,
  onDone,
}: {
  id: string;
  posting: boolean;
  kindKey: string;
  current: Audience;
  updatedAt: string;
  onClose: () => void;
  onChanged: () => void;
  onDone: () => void;
}) {
  const t = useTranslations("portal.marketplace");
  const words = useWords();
  const allowed = useAllowedVisibility(kindKey);
  const [value, setValue] = React.useState(current);
  const [seen] = React.useState(updatedAt);
  const [tried, setTried] = React.useState(false);
  const missing = value.visibility === "private_pool" && !value.partners.length;
  const save = useMutation({
    mutationFn: async () => {
      const ui = createUiClient();
      const metadata = {
        source: "portal.marketplace.request_workspace.release",
      };
      const samePool =
        [...value.partners].sort().join() ===
        [...current.partners].sort().join();
      if (value.visibility === "private_pool" && !samePool) {
        accepted(
          await ui.marketplacePrivatePoolUpsert({
            requestId: id,
            privatePool: value.partners,
            // A list someone else changed after this window opened is not overwritten.
            expectedUpdatedAt: seen || null,
            metadata,
          }),
        );
      }
      if (posting)
        accepted(
          await ui.marketplacePublishRequest({
            requestId: id,
            releaseState: value.visibility,
          }),
        );
      else if (value.visibility !== current.visibility)
        accepted(
          await ui.marketplaceRequestRelease({
            requestId: id,
            releaseState: value.visibility,
            metadata,
          }),
        );
    },
    onSuccess: onDone,
    onError: onChanged,
  });
  return (
    <ActionDialog
      testId={`${TEST_ID}-release`}
      title={posting ? t("create.post") : t("audience.title")}
      note={posting ? t("audience.postNote") : undefined}
      action={posting ? t("create.post") : t("save")}
      busy={save.isPending}
      error={
        save.isError
          ? words.error(
              save.error,
              t(posting ? "audience.postFailed" : "audience.changeFailed"),
            )
          : null
      }
      onClose={onClose}
      onConfirm={() => {
        setTried(true);
        if (!missing) save.mutate();
      }}
    >
      <AudienceFields
        name="release_state"
        labelHidden={!posting}
        value={value}
        onChange={setValue}
        allowed={allowed}
        disabled={save.isPending}
        error={tried && missing ? t("audience.required") : undefined}
      />
    </ActionDialog>
  );
}

function StateDialog({
  id,
  mode,
  onClose,
  onDone,
}: {
  id: string;
  mode: StateChange;
  onClose: () => void;
  onDone: () => void;
}) {
  const t = useTranslations("portal.marketplace");
  const words = useWords();
  const [reason, setReason] = React.useState("");
  const save = useMutation({
    mutationFn: async () => {
      const ui = createUiClient();
      return accepted(
        mode !== "reopen"
          ? await ui.marketplaceCancelRequest({
              requestId: id,
              reason: reason.trim() || null,
            })
          : await ui.marketplaceRequestReopen({
              requestId: id,
              metadata: {
                source: "portal.marketplace.request_workspace.reopen",
              },
            }),
      );
    },
    onSuccess: onDone,
  });
  return (
    <ActionDialog
      testId={`${TEST_ID}-${mode}`}
      title={t(`${mode}.title`)}
      note={t(`${mode}.note`)}
      action={t(`${mode}.confirm`)}
      kind={mode !== "reopen" ? "danger" : "main"}
      busy={save.isPending}
      error={save.isError ? words.error(save.error, t(`${mode}.failed`)) : null}
      onClose={onClose}
      onConfirm={() => save.mutate()}
    >
      {mode === "close" ? (
        <Field
          htmlFor={`${TEST_ID}-close-reason`}
          label={t("close.reason")}
          optional={t("optional")}
        >
          <textarea
            rows={2}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            className={cn(fieldClasses, "py-2")}
          />
        </Field>
      ) : null}
    </ActionDialog>
  );
}
