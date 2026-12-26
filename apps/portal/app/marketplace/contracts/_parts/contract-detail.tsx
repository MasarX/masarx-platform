"use client";

import * as React from "react";
import Link from "next/link";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@masarx/ui/client";
import { ActionButton, ActionLink, Blank, Card, Chip, Facts, Field, fieldClasses, Notice, PageHead, Screen, Split, Technical, type Tone } from "../../../_kit";
import { useFormat, usePortal } from "../../../_kit/client";
import { loadCompanyNames, unique } from "../../_partner/queries";
import {
  accepted, agreedPrice, FINISHABLE_WORK, isolate, joinFacts, OPEN_DISPUTE, parseAmount, paymentState, record, records, RefusedError, text, words,
  type Json, type PaymentState,
} from "../../_partner/records";
import { ActionDialog, DoneNotice, FormProblem, Item, LoadingBlock, Metrics, NoAccess, ReadFailed, usePriceText, useStatus, useWord } from "../../_partner/shared";

const TEST_ID = "portal-marketplace-contract-room";
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const TABS = ["work", "disputes", "payments"];
const DISPUTE_CATEGORIES = ["general", "proof", "capacity", "pricing"];
const PAYMENT_TONES: Record<PaymentState, Tone> = {
  waiting: "neutral", ready: "warning", disputed: "danger", manual: "neutral", paid: "success", reversed: "danger",
};
/** Terms with a line of their own; anything else the two sides agreed is listed after them. */
const KNOWN_TERMS = new Set(["service_level", "proof_requirements", "amount", "currency", "rate_basis", "notes"]);

type Dialog = { kind: "approve" | "reverse"; work: Json } | { kind: "dispute"; key: string }
  | { kind: "withdrawAward" | "end" | "change" }
  | { kind: "answer"; decision: Decision; change: Json };
type Decision = "approve" | "reject" | "withdraw";
/** The server changes or ends a contract only while it runs and none of its work is finished. */
const RUNNING = ["active", "materialized", "executing"];

export function ContractDetail({ contractId }: { contractId: string }) {
  const t = useTranslations("portal.contracts");
  const { can, href, organization, scopeType } = usePortal();
  const allowed = can("marketplace_contracts.read");
  const valid = UUID.test(contractId);
  const room = useQuery({
    queryKey: ["marketplace-contract", contractId],
    enabled: allowed && valid,
    retry: (count, error) => !(error instanceof RefusedError) && count < 1,
    queryFn: async () => {
      const data = record(await accepted(createUiClient().marketplaceContractRoom({ contractId })));
      const contract = record(data.contract);
      if (!contract.id) throw new RefusedError("contract_not_found");
      const names = await loadCompanyNames(unique([contract.supplier_organization_id, contract.requester_organization_id]), organization, can);
      return { data, names };
    },
  });
  const back = { href: href("/marketplace/contracts"), label: t("title") };

  if (!allowed || !valid || (room.error instanceof RefusedError && room.error.code === "contract_not_found")) {
    return (
      <Screen data-testid={`${TEST_ID}-unavailable`}>
        <PageHead title={t("contract")} back={back} />
        {allowed ? (
          <Card><Blank action={<ActionLink href={back.href} data-testid={`${TEST_ID}-unavailable-back`}>{t("backToList")}</ActionLink>}>{t("notFound")}</Blank></Card>
        ) : (
          <NoAccess>{t("noAccess")}</NoAccess>
        )}
      </Screen>
    );
  }
  if (!room.data) {
    return (
      <Screen>
        <PageHead title={t("contract")} back={back} />
        {room.isError ? <Card><ReadFailed error={room.error} onRetry={() => void room.refetch()}>{t("loadFailed")}</ReadFailed></Card> : <LoadingBlock />}
      </Screen>
    );
  }
  return <Contract data={room.data.data} names={room.data.names} back={back} staff={scopeType === "platform"} />;
}

function Contract({ data, names, back, staff }: { data: Json; names: Map<string, string>; back: { href: string; label: string }; staff: boolean }) {
  const t = useTranslations("portal.contracts");
  const tk = useTranslations("portal.kit.page");
  const { can, href, organization } = usePortal();
  const format = useFormat();
  const statusOf = useStatus();
  const word = useWord();
  const priceText = usePriceText();
  const cache = useQueryClient();
  // Mounted only after the read, in the browser, so the address can decide the first tab.
  const [tab, setTab] = React.useState(() => {
    const wanted = new URLSearchParams(window.location.search).get("tab") ?? "";
    return TABS.includes(wanted) ? wanted : "work";
  });
  const [dialog, setDialog] = React.useState<Dialog | null>(null);
  const [done, setDone] = React.useState("");

  const contract = record(data.contract);
  const request = record(data.request);
  const award = record(data.award);
  const offer = record(data.offer);
  const contractId = text(contract.id);
  const work = records(data.work_packages);
  const disputes = records(data.disputes);
  const customerId = text(contract.requester_organization_id);
  const partnerId = text(contract.supplier_organization_id);
  const isCustomer = customerId === organization?.id;
  const isPartner = partnerId === organization?.id;
  const company = (id: unknown) => isolate(names.get(text(id)) ?? "") || (text(id) === customerId ? t("theCustomer") : t("thePartner"));
  const ownEvents = records(data.finance_events).filter((event) => staff || event.organization_id === organization?.id);

  const price = agreedPrice({ offer, award, contract, request });
  const amount = price ? format.money(price.amount, price.currency) : "";
  const openDisputes = disputes.filter((dispute) => OPEN_DISPUTE.includes(text(dispute.status)));
  const states = work.map((entry) => ({ entry, state: paymentState(entry, contract, disputes) }));
  const toPay = states.filter(({ state }) => state === "ready" || state === "disputed" || state === "manual").length;
  const finished = work.filter((entry) => ["completed", "settled"].includes(text(entry.status))).length;
  const maySettle = can("marketplace_contracts.write") && (isCustomer || isPartner);
  // The money goes back from the partner; platform staff may do it after deciding a dispute.
  const mayReverse = can("marketplace_contracts.write") && (isPartner || staff);
  const mayDispute = can("marketplace_disputes.write") && (isCustomer || isPartner);
  const canWrite = can("marketplace_contracts.write");
  const running = RUNNING.includes(text(contract.status)) && !finished;
  const mayChange = canWrite && running && (isCustomer || isPartner);
  // A dispute keeps the contract alive for both companies; platform staff, who decide it, can still end it.
  const mayEnd = canWrite && running && (isCustomer || isPartner || staff);
  const endBlocked = openDisputes.length > 0 && !staff;
  const change = record(contract.pending_change);
  const askedByUs = change.proposed_by_organization_id === organization?.id;
  const changePrice = typeof change.amount === "number" ? (price ? format.money(change.amount, price.currency) : format.number(change.amount)) : "";
  const ending = record(record(contract.metadata).termination);
  const endedBy = [customerId, partnerId].includes(text(ending.by_organization_id)) ? company(ending.by_organization_id) : "MasarX";
  const firstReady = states.find(({ state }) => state === "ready")?.entry;
  const name = text(request.title) || text(record(work[0]?.summary).title) || t("untitled", { date: format.date(contract.created_at) });
  const workName = (entry: Json) => isolate(text(record(entry.summary).title)) || t("workPackage");
  const status = openDisputes.length ? { label: t("status.disputed"), tone: "danger" as const } : statusOf(contract.status);

  // Read again after every try: when an answer is lost, the page shows what was really saved.
  const refresh = () =>
    Promise.all([["marketplace-contract", contractId], ["marketplace-contracts"], ["marketplace-settlement", contractId], ["marketplace-provider"], ["marketplace-request"], ["portal-list"]].map((queryKey) => cache.invalidateQueries({ queryKey })));
  const act = async (call: () => Promise<unknown>, message: string) => {
    try {
      await call();
    } catch (error) {
      void refresh();
      throw error;
    }
    setDialog(null);
    setDone(message);
    void refresh();
  };
  const open = (next: Dialog) => {
    setDone("");
    setDialog(next);
  };

  const terms: Json = { ...record(offer.terms), ...record(contract.terms) };
  const proof = [terms.proof_requirements].flat().map(word).filter(Boolean).join(t("comma"));
  const extraTerms = Object.entries(terms).filter(([key, value]) => !KNOWN_TERMS.has(key) && ["string", "number"].includes(typeof value) && value !== "");
  const facts = [
    { label: t("terms.partner"), value: company(partnerId) },
    { label: t("terms.customer"), value: company(customerId) },
    ...(can("marketplace_requests.read") && request.id
      ? [{ label: t("terms.request"), value: <Link className="text-ui-accent underline-offset-4 hover:underline" href={href(`/marketplace/requests/${text(request.id)}`)}>{t("terms.openRequest")}</Link> }]
      : []),
    { label: t("terms.price"), value: priceText(price) },
    { label: t("terms.service"), value: word(terms.service_level) },
    { label: t("terms.proof"), value: proof },
    { label: t("terms.serviceDay"), value: format.date(record(request.request_details).service_date) },
    { label: t("terms.paid"), value: word(contract.settlement_mode_key) },
    { label: t("terms.owner"), value: word(contract.ownership_mode_key) },
    { label: t("terms.reason"), value: text(award.award_reason) },
    { label: t("terms.notes"), value: text(terms.notes) },
    ...(contract.status === "terminated"
      ? [
          { label: t("terms.endedBy"), value: endedBy },
          { label: t("terms.endReason"), value: text(ending.reason) },
        ]
      : []),
    ...extraTerms.map(([key, value]) => ({ label: words(key), value: word(String(value)) })),
    { label: t("columns.started"), value: format.date(contract.activated_at) },
    { label: t("columns.finished"), value: format.date(contract.completed_at) },
  ].filter((fact) => fact.value);

  const performance = (entry: Json) => {
    const given = record(record(entry.metadata).proof);
    const estimate = record(entry.summary).shipment_estimate;
    return joinFacts(
      typeof given.delivered === "number" ? t("work.delivered", { count: given.delivered }) : "",
      typeof given.returned === "number" ? t("work.returned", { count: given.returned }) : "",
      typeof given.delivered !== "number" && typeof estimate === "number" ? t("work.planned", { count: estimate }) : "",
      given.proof_quality ? t("work.quality", { score: format.number(given.proof_quality) }) : "",
      entry.completed_at ? t("work.finishedOn", { date: format.date(entry.completed_at) }) : "",
    );
  };
  const workAction = (entry: Json, state: PaymentState) => {
    if (state === "ready" && maySettle) {
      return <ActionButton size="sm" kind={entry === firstReady ? "main" : "line"} onClick={() => open({ kind: "approve", work: entry })} data-testid={`${TEST_ID}-finalize-${text(entry.id)}`}>{t("approve.submit")}</ActionButton>;
    }
    if (state === "paid" && mayReverse) {
      return <ActionButton size="sm" onClick={() => open({ kind: "reverse", work: entry })} data-testid={`${TEST_ID}-reverse-${text(entry.id)}`}>{t("reverse.open")}</ActionButton>;
    }
    if (state === "waiting" && isPartner && FINISHABLE_WORK.includes(text(entry.status))) {
      return <ActionLink size="sm" href={href("/marketplace/provider")}>{t("work.finishInMyWork")}</ActionLink>;
    }
    return null;
  };

  return (
    <Screen data-testid={`${TEST_ID}-ready`}>
      <PageHead
        title={<bdi>{name}</bdi>}
        back={back}
        status={<Chip tone={status.tone}>{status.label}</Chip>}
        actions={
          <>
            {mayChange && !text(change.id) ? <ActionButton icon="edit" onClick={() => open({ kind: "change" })} data-testid={`${TEST_ID}-change-open`}>{t("change.open")}</ActionButton> : null}
            {mayDispute && contract.status !== "pending_acceptance" ? <ActionButton icon="flag" onClick={() => open({ kind: "dispute", key: crypto.randomUUID() })} data-testid={`${TEST_ID}-dispute-open`}>{t("dispute.open")}</ActionButton> : null}
            {mayEnd && !endBlocked ? <ActionButton kind="quiet" onClick={() => open({ kind: "end" })} data-testid={`${TEST_ID}-end-open`}>{t("end.open")}</ActionButton> : null}
          </>
        }
      />
      <DoneNotice message={done} onClose={() => setDone("")} testId={`${TEST_ID}-done`} />
      {contract.status === "pending_acceptance" ? (
        <Notice
          tone="warning"
          icon="clock"
          actions={
            isPartner ? (
              <ActionLink href={href("/marketplace/provider")}>{t("answerNow")}</ActionLink>
            ) : isCustomer && can("marketplace_awards.write") ? (
              <ActionButton size="sm" onClick={() => open({ kind: "withdrawAward" })} data-testid={`${TEST_ID}-withdraw-open`}>{t("withdrawAward.open")}</ActionButton>
            ) : null
          }
        >
          {isPartner ? t("waitingForYou") : t("waitingForPartner", { partner: company(partnerId) })}
        </Notice>
      ) : null}
      {text(change.id) && running ? (
        <Notice
          tone="warning"
          icon="clock"
          data-testid={`${TEST_ID}-change`}
          actions={
            mayChange ? (
              <>
                {(askedByUs ? (["withdraw"] as const) : (["approve", "reject"] as const)).map((decision) => (
                  <ActionButton key={decision} size="sm" kind={decision === "approve" ? "main" : "line"} onClick={() => open({ kind: "answer", decision, change })} data-testid={`${TEST_ID}-change-${decision}`}>{t(`change.${decision}`)}</ActionButton>
                ))}
              </>
            ) : null
          }
        >
          <p className="font-medium">{askedByUs ? t("change.waiting") : t("change.asked", { company: company(change.proposed_by_organization_id) })}</p>
          {changePrice ? <p>{amount ? t("change.price", { from: isolate(amount), to: isolate(changePrice) }) : t("change.priceNew", { to: isolate(changePrice) })}</p> : null}
          {text(change.notes) ? <p>{t("terms.notes")}: <bdi>{text(change.notes)}</bdi></p> : null}
          {text(change.reason) ? <p>{t("reverse.reason")}: <bdi>{text(change.reason)}</bdi></p> : null}
        </Notice>
      ) : null}
      {mayEnd && endBlocked ? <p className="text-[13px] text-ui-subtle">{t("end.disputed")}</p> : null}
      <Metrics
        items={[
          { label: t("terms.price"), value: amount || t("none"), note: price?.basis ? t("per", { basis: word(price.basis) }) : null },
          { label: t("metrics.workDone"), value: t("metrics.ofTotal", { done: finished, total: work.length }) },
          {
            label: isPartner ? t("metrics.toReceive") : t("metrics.toPay"),
            value: price ? format.money(price.amount * toPay, price.currency) : t("none"),
            tone: toPay ? "warning" : undefined,
          },
          {
            label: t("metrics.openDisputes"),
            value: format.number(openDisputes.length),
            tone: openDisputes.length ? "warning" : undefined,
            note: openDisputes.length ? t("metrics.blocksPayment") : null,
          },
        ]}
      />
      <Split
        main={
          <Tabs value={tab} onValueChange={setTab}>
            <TabsList className="flex w-full overflow-x-auto">
              {([["work", work.length], ["disputes", disputes.length], ["payments", ownEvents.length]] as const).map(([key, count]) => (
                <TabsTrigger key={key} value={key} className="min-h-[44px] whitespace-nowrap text-sm md:min-h-[40px]">
                  {t(`tabs.${key}`)} {count ? <span className="ms-1 font-mono text-xs text-ui-subtle">{count}</span> : null}
                </TabsTrigger>
              ))}
            </TabsList>
            <TabsContent value="work">
              <Card aria-label={t("tabs.work")}>
                {work.length ? (
                  <ul className="m-0 list-none p-0">
                    {states.map(({ entry, state }) => (
                      <Item
                        key={text(entry.id)}
                        title={workName(entry)}
                        sub={performance(entry)}
                        chip={state === "waiting" ? statusOf(entry.status) : { label: t(`payment.${state}`), tone: PAYMENT_TONES[state] }}
                        actions={
                          <>
                            {amount ? <bdi className="font-medium tabular-nums">{amount}</bdi> : null}
                            {workAction(entry, state)}
                          </>
                        }
                      >
                        {state === "disputed" ? <p className="mt-1 text-[13px] text-ui-danger">{t("work.blocked")}</p> : null}
                        {state === "paid" && isCustomer && !staff ? <p className="mt-1 text-[13px] text-ui-subtle">{t("reverse.partnerOnly", { partner: company(partnerId) })}</p> : null}
                        {text(record(record(entry.metadata).proof).notes) ? <p className="mt-1 text-[13px]"><bdi>{text(record(record(entry.metadata).proof).notes)}</bdi></p> : null}
                      </Item>
                    ))}
                  </ul>
                ) : (
                  <Blank>{t("work.empty")}</Blank>
                )}
              </Card>
            </TabsContent>
            <TabsContent value="disputes">
              <Card aria-label={t("tabs.disputes")}>
                {disputes.length ? (
                  <ul className="m-0 list-none p-0">
                    {disputes.map((dispute) => (
                      <Item
                        key={text(dispute.id)}
                        title={text(dispute.title) || t("dispute.untitled")}
                        sub={joinFacts(
                          t.has(`dispute.categories.${text(dispute.category)}`) ? t(`dispute.categories.${text(dispute.category)}`) : words(dispute.category),
                          t("dispute.openedBy", { company: company(dispute.opened_by_organization_id), date: format.date(dispute.created_at) }),
    )}
                        chip={statusOf(dispute.status)}
                      >
                        {text(dispute.description) ? <p className="mt-1"><bdi>{text(dispute.description)}</bdi></p> : null}
                        {text(dispute.resolution) ? <p className="mt-1 text-[13px] text-ui-muted">{t("dispute.resolution", { text: isolate(text(dispute.resolution)) })}</p> : null}
                      </Item>
                    ))}
                  </ul>
                ) : (
                  <Blank>{t("dispute.empty")}</Blank>
                )}
              </Card>
            </TabsContent>
            <TabsContent value="payments">
              <Card aria-label={t("tabs.payments")}>
                {ownEvents.length ? (
                  <ul className="m-0 list-none p-0">
                    {ownEvents.map((event) => (
                      <Item
                        key={text(event.id)}
                        title={t.has(`events.${text(event.event_type)}`) ? t(`events.${text(event.event_type)}`) : words(event.event_type)}
                        sub={joinFacts(staff ? company(event.organization_id) : "", format.dateTime(event.occurred_at))}
                        actions={<bdi className="font-medium tabular-nums">{format.money(event.amount, event.currency)}</bdi>}
                      >
                        {text(record(event.metadata).reason) ? <p className="mt-1 text-[13px]"><bdi>{text(record(event.metadata).reason)}</bdi></p> : null}
                      </Item>
                    ))}
                  </ul>
                ) : (
                  <Blank>{t("payments.none")}</Blank>
                )}
              </Card>
            </TabsContent>
          </Tabs>
        }
        side={
          <>
            <Card title={t("terms.title")}><Facts items={facts} /></Card>
            <Technical label={tk("technical")}>
              <Facts
                items={[
                  { label: t("technical.contract"), value: contractId, mono: true },
                  { label: t("technical.request"), value: text(request.id), mono: true },
                  ...work.map((entry) => ({ label: t("workPackage"), value: text(entry.id), mono: true })),
                  ...work.map((entry) => ({ label: t("technical.reference"), value: text(record(entry.execution_ref).external_ref), mono: true })),
                  ...records(data.settlements).filter((batch) => staff || batch.organization_id === organization?.id).map((batch) => ({ label: t("technical.payment"), value: text(batch.id), mono: true })),
                ].filter((item) => item.value)}
              />
            </Technical>
          </>
        }
      />
      {dialog?.kind === "approve" ? (
        <ActionDialog
          title={t("approve.title", { work: workName(dialog.work) })}
          description={t("approve.text", { amount: amount || t("none"), customer: company(customerId), partner: company(partnerId) })}
          submit={t("approve.submit")}
          testId={`${TEST_ID}-finalize`}
          onClose={() => setDialog(null)}
          onSubmit={() =>
            act(
              () => accepted(createUiClient().marketplaceSettlementFinalize({ contractId, workPackageId: text(dialog.work.id), metadata: { source: "portal.marketplace.contract_room.finalize" } })),
              t("approve.done")
            )
          }
        />
      ) : null}
      {dialog?.kind === "reverse" ? (
        <ActionDialog
          title={t("reverse.title", { work: workName(dialog.work) })}
          description={t("reverse.text", { amount: amount || t("none"), customer: company(customerId), partner: company(partnerId) })}
          submit={t("reverse.submit")}
          kind="danger"
          testId={`${TEST_ID}-reverse`}
          onClose={() => setDialog(null)}
          onSubmit={(form) =>
            act(
              () => accepted(createUiClient().marketplaceSettlementReverse({ workPackageId: text(dialog.work.id), reason: text(form.get("reason")) || null, metadata: { source: "portal.marketplace.contract_room.reverse" } })),
              t("reverse.done")
            )
          }
        >
          <Field label={t("reverse.reason")} htmlFor="reverse-reason"><textarea name="reason" rows={3} required maxLength={500} className={`${fieldClasses} py-2`} /></Field>
        </ActionDialog>
      ) : null}
      {dialog?.kind === "withdrawAward" || dialog?.kind === "end" ? (
        <ActionDialog
          title={t(`${dialog.kind}.title`)}
          description={t(`${dialog.kind}.text`, { partner: company(partnerId) })}
          submit={t(`${dialog.kind}.open`)}
          kind="danger"
          testId={`${TEST_ID}-${dialog.kind === "end" ? "end" : "withdraw"}`}
          onClose={() => setDialog(null)}
          onSubmit={(form) => {
            const reason = text(form.get("reason"));
            if (!reason) throw new FormProblem(t("errors.reason_required"));
            return act(
              () =>
                accepted(
                  dialog.kind === "end"
                    ? createUiClient().marketplaceTerminateContract({ contractId, reason, metadata: { source: "portal.marketplace.contract_room.end" } })
                    : createUiClient().marketplaceWithdrawAward({ awardId: text(contract.award_id) || text(award.id), reason })
                ),
              t(`${dialog.kind}.done`)
            );
          }}
        >
          <Field label={t("change.reason")} htmlFor="end-reason"><textarea name="reason" rows={3} required maxLength={500} className={`${fieldClasses} py-2`} /></Field>
        </ActionDialog>
      ) : null}
      {dialog?.kind === "change" ? (
        <ActionDialog
          title={t("change.open")}
          description={t("change.text")}
          submit={t("change.send")}
          testId={`${TEST_ID}-change-dialog`}
          onClose={() => setDialog(null)}
          onSubmit={(form) => {
            const typed = text(form.get("amount"));
            const value = typed ? parseAmount(typed) : null;
            if (typed && (value === null || value <= 0)) throw new FormProblem(t("errors.amount_invalid"));
            const notes = text(form.get("notes"));
            const next = {
              amount: value === null || value === price?.amount ? null : value,
              notes: notes && notes !== text(record(contract.terms).notes) ? notes : null,
            };
            if (next.amount === null && next.notes === null) throw new FormProblem(t("errors.change_empty"));
            const reason = text(form.get("reason"));
            if (!reason) throw new FormProblem(t("errors.reason_required"));
            return act(() => accepted(createUiClient().marketplaceProposeContractChange({ contractId, ...next, reason })), t("change.done"));
          }}
        >
          <Field label={price?.currency ? t("change.newPrice", { currency: price.currency }) : t("terms.price")} hint={amount ? t("change.now", { amount: isolate(amount) }) : undefined} htmlFor="change-amount">
            <input name="amount" inputMode="decimal" autoComplete="off" defaultValue={price ? String(price.amount) : ""} className={fieldClasses} />
          </Field>
          <Field label={t("terms.notes")} optional={t("optional")} htmlFor="change-notes"><textarea name="notes" rows={2} maxLength={1000} defaultValue={text(record(contract.terms).notes)} className={`${fieldClasses} py-2`} /></Field>
          <Field label={t("change.reason")} htmlFor="change-reason"><textarea name="reason" rows={2} required maxLength={500} className={`${fieldClasses} py-2`} /></Field>
        </ActionDialog>
      ) : null}
      {dialog?.kind === "answer" ? (
        <ActionDialog
          title={t(`change.confirm.${dialog.decision}`)}
          description={dialog.decision === "approve" && changePrice ? t("change.priceNew", { to: isolate(changePrice) }) : t("change.keeps")}
          submit={t(`change.${dialog.decision}`)}
          testId={`${TEST_ID}-answer`}
          onClose={() => setDialog(null)}
          onSubmit={() =>
            act(
              () => accepted(createUiClient().marketplaceRespondContractChange({ contractId, changeId: text(dialog.change.id), decision: dialog.decision })),
              t(`change.answered.${dialog.decision}`)
            )
          }
        />
      ) : null}
      {dialog?.kind === "dispute" ? (
        <ActionDialog
          title={t("dispute.open")}
          description={t("dispute.text")}
          submit={t("dispute.open")}
          testId={`${TEST_ID}-dispute`}
          onClose={() => setDialog(null)}
          onSubmit={async (form) => {
            await act(
              () =>
                accepted(createUiClient().marketplaceOpenDispute({
                  contractId,
                  workPackageId: text(form.get("work_package_id")) || null,
                  title: text(form.get("title")) || null,
                  description: text(form.get("description")) || null,
                  category: text(form.get("category")) || "general",
                  // Trying again after a lost answer must not open a second dispute.
                  idempotencyKey: dialog.key,
                  metadata: { source: "portal.marketplace.contract_room.dispute" },
                })),
              t("dispute.done")
            );
            setTab("disputes");
          }}
        >
          {work.length ? (
            <Field label={t("workPackage")} htmlFor="dispute-work">
              <select name="work_package_id" className={fieldClasses}>
                {work.map((entry) => <option key={text(entry.id)} value={text(entry.id)}>{workName(entry)}</option>)}
                <option value="">{t("dispute.wholeContract")}</option>
              </select>
            </Field>
          ) : null}
          <Field label={t("dispute.about")} htmlFor="dispute-about">
            <select name="category" className={fieldClasses}>
              {DISPUTE_CATEGORIES.map((category) => <option key={category} value={category}>{t(`dispute.categories.${category}`)}</option>)}
            </select>
          </Field>
          <Field label={t("dispute.titleLabel")} htmlFor="dispute-title"><input name="title" required maxLength={120} className={fieldClasses} /></Field>
          <Field label={t("dispute.what")} htmlFor="dispute-what"><textarea name="description" rows={4} maxLength={2000} className={`${fieldClasses} py-2`} /></Field>
        </ActionDialog>
      ) : null}
    </Screen>
  );
}
