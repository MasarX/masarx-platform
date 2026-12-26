"use client";

import * as React from "react";
import Link from "next/link";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { ActionButton, ActionLink, Blank, Card, Chip, Field, fieldClasses, Notice, PageHead, Screen, Split } from "../../../_kit";
import { useFormat, usePortal, useSettingText } from "../../../_kit/client";
import { loadCompanyNames, unique } from "../../_partner/queries";
import {
  accepted, agreedPrice, FINISHABLE_WORK, isOpenRequest, isolate, isoToWallTime, joinFacts, parseAmount, record, records, splitList, text, wallTimeToIso, type Json,
} from "../../_partner/records";
import { ActionDialog, DoneNotice, FormProblem, Item, LoadingBlock, NoAccess, ReadFailed, ShortList, usePriceText, useStatus, useWord } from "../../_partner/shared";
import { TypedTimeNote } from "../../../_kit/typed-time-note";

const TEST_ID = "portal-marketplace-provider-workboard";
const CLOSED = ["completed", "settled", "rejected", "cancelled", "terminated"];
const SCORES = ["5", "4", "3", "2", "1"];

type Dialog =
  | { kind: "accept" | "decline"; award: Json; offer: Json | undefined }
  | { kind: "offer"; request: Json; offer: Json | null }
  | { kind: "withdraw"; request: Json; offer: Json }
  | { kind: "finish"; work: Json }
  | { kind: "availability"; window: Json | null };

export function ProviderWork({ title }: { title?: string }) {
  const t = useTranslations("portal.provider");
  const { can, href, organization } = usePortal();
  const allowed = can("marketplace_offers.read");
  const queryKey = ["marketplace-provider", organization?.id];
  const board = useQuery({
    queryKey,
    enabled: allowed,
    queryFn: async () => {
      const data = record(await accepted(createUiClient().marketplaceProviderWorkboard()));
      const customers = [...records(data.visible_requests), ...records(data.awards), ...records(data.contracts)].map((row) => row.requester_organization_id);
      return { data, names: await loadCompanyNames(unique(customers), organization, can) };
    },
  });
  const profile = record(board.data?.data.participant_profile);

  let body: React.ReactNode;
  if (!allowed) body = <NoAccess>{t("noAccess")}</NoAccess>;
  else if (!board.data) {
    body = board.isError ? <Card><ReadFailed error={board.error} onRetry={() => void board.refetch()}>{t("loadFailed")}</ReadFailed></Card> : <LoadingBlock />;
  } else if (!profile.id) {
    body = (
      <Card data-testid={`${TEST_ID}-not-partner`}>
        <Blank action={can("marketplace_requests.read") ? <ActionLink href={href("/marketplace/requests")}>{t("seeRequests")}</ActionLink> : null}>
          {t("notPartner", { company: organization?.name ?? t("yourCompany") })}
        </Blank>
      </Card>
    );
  } else body = <Board data={board.data.data} names={board.data.names} queryKey={queryKey} />;

  return (
    <Screen data-testid={`${TEST_ID}-ready`}>
      <PageHead title={title ?? t("title")} />
      {body}
    </Screen>
  );
}

function Board({ data, names, queryKey }: { data: Json; names: Map<string, string>; queryKey: unknown[] }) {
  const t = useTranslations("portal.provider");
  const { can, href, organization, timeZone } = usePortal();
  const format = useFormat();
  const statusOf = useStatus();
  const word = useWord();
  const priceText = usePriceText();
  const cache = useQueryClient();
  const [dialog, setDialog] = React.useState<Dialog | null>(null);
  const [done, setDone] = React.useState("");
  const open = (next: Dialog) => {
    setDone("");
    setDialog(next);
  };
  const act = async (call: () => Promise<unknown>, message: string) => {
    try {
      await call();
    } catch (error) {
      void cache.invalidateQueries({ queryKey });
      throw error;
    }
    setDialog(null);
    setDone(message);
    await Promise.all([queryKey, ["marketplace-contracts"], ["marketplace-contract"], ["marketplace-pools"], ["portal-list"]].map((key) => cache.invalidateQueries({ queryKey: key })));
  };

  const profile = record(data.participant_profile);
  const requests = records(data.visible_requests);
  const offers = records(data.offers);
  const work = records(data.work_packages);
  const contracts = records(data.contracts);
  const requestById = new Map(requests.map((request) => [request.id, request]));
  const offerByRequest = new Map(offers.map((offer) => [offer.request_id, offer]));
  const offerById = new Map(offers.map((offer) => [offer.id, offer]));
  const workByContract = new Map(work.map((entry) => [entry.contract_id, entry]));
  const company = (id: unknown) => names.get(text(id)) ?? "";
  const titleOf = (requestId: unknown, entry?: Json) =>
    isolate(text(requestById.get(requestId)?.title) || text(record(entry?.summary).title)) || t("untitledRequest");
  const dueOf = (entry: Json) => text(record(requestById.get(entry.request_id)?.request_details).service_date);
  const today = isoToWallTime(new Date().toISOString(), timeZone).slice(0, 10);

  const approved = profile.status === "approved" && profile.compliance_state === "approved";
  const mayAnswer = can("marketplace_awards.write");
  const mayOffer = can("marketplace_offers.write") && approved;
  const mayFinish = can("marketplace_work_packages.write") || can("marketplace_contracts.write");
  const mayPlan = can("marketplace_participants.write") && profile.status === "approved";

  const waiting = records(data.awards).filter((award) => award.status === "pending_acceptance");
  const active = work
    .filter((entry) => !CLOSED.includes(text(entry.status)))
    .sort((a, b) => (dueOf(a) || "9999").localeCompare(dueOf(b) || "9999"));
  const openRequests = requests.filter((request) => isOpenRequest(request, organization?.id));
  const windows = records(data.availability_windows)
    .filter((window) => new Date(text(window.ends_at)) > new Date())
    .sort((a, b) => text(a.starts_at).localeCompare(text(b.starts_at)));
  const running = contracts.filter((contract) => !CLOSED.includes(text(contract.status)) && contract.status !== "pending_acceptance");
  const firstFinish = !waiting.length || !mayAnswer ? active.find((entry) => FINISHABLE_WORK.includes(text(entry.status))) : undefined;

  const seeAll = (path: string, name: string) => (
    <Link href={href(path)} aria-label={t("seeAllOf", { name })} className="inline-flex min-h-[44px] items-center font-medium text-ui-accent underline-offset-4 hover:underline md:min-h-[24px]">{t("seeAll")}</Link>
  );
  const requestFacts = (request: Json) => {
    const details = record(request.request_details);
    return joinFacts(
      company(request.requester_organization_id),
      text(details.city),
      typeof details.shipment_capacity === "number" ? t("shipments", { count: details.shipment_capacity }) : "",
      details.service_date ? t("forDay", { day: format.day(details.service_date) }) : "",
      request.expires_at ? t("closes", { time: format.dateTime(request.expires_at) }) : ""
    );
  };
  const windowDay = (window: Json) => {
    const [first, last] = [format.day(window.starts_at), format.day(window.ends_at)];
    return first === last ? first : `${first} – ${last}`;
  };
  const capacityChip = (window: Json) => {
    const status = text(window.availability_status);
    if (status === "unavailable") return <Chip>{t("availability.unavailable")}</Chip>;
    if (status === "reserved") return <Chip tone="info">{t("availability.reserved")}</Chip>;
    const shipments = record(window.capacity).shipments;
    return <Chip tone="success">{typeof shipments === "number" ? t("shipments", { count: shipments }) : t("availability.available")}</Chip>;
  };

  return (
    <>
      <DoneNotice message={done} onClose={() => setDone("")} testId={`${TEST_ID}-done`} />
      {approved ? null : <Notice tone="warning">{text(profile.status) === "suspended" ? t("suspended") : t("notApproved")}</Notice>}
      {waiting.map((award, index) => {
        const offer = offerById.get(award.offer_id);
        const proof = splitList([record(award.award_terms).proof_requirements].flat().join(",")).map(word).join(t("comma"));
        return (
          <section key={text(award.id)} aria-label={titleOf(award.request_id)} data-testid={`${TEST_ID}-award-${text(award.id)}`} className="flex flex-wrap items-center gap-3 rounded-2xl border border-ui-accent bg-ui-surface p-4">
            <div className="min-w-0 flex-1 basis-56">
              <div className="mb-1 flex flex-wrap items-center gap-2">
                <Chip tone="success">{t("award.won")}</Chip>
                {award.expires_at ? <span className="text-[13px] text-ui-subtle">{t("award.answerBy", { time: format.dateTime(award.expires_at) })}</span> : null}
              </div>
              <h2 className="text-base font-semibold"><bdi>{titleOf(award.request_id)}</bdi></h2>
              <p className="text-ui-muted">
                {joinFacts(company(award.requester_organization_id), priceText(agreedPrice({ offer, award, request: requestById.get(award.request_id) })))}
              </p>
              <p className="text-[13px] text-ui-subtle">
                {joinFacts(dueOf(award) ? t("work.due", { day: format.day(dueOf(award)) }) : "", proof ? t("award.proof", { list: proof }) : "", text(award.award_reason))}
              </p>
            </div>
            {mayAnswer ? (
              <div className="flex gap-2 max-md:w-full max-md:[&>*]:flex-1">
                <ActionButton kind={index === 0 ? "main" : "line"} onClick={() => open({ kind: "accept", award, offer })} data-testid={`${TEST_ID}-award-accept-${text(award.id)}`}>{t("award.accept")}</ActionButton>
                <ActionButton onClick={() => open({ kind: "decline", award, offer })} data-testid={`${TEST_ID}-award-reject-${text(award.id)}`}>{t("award.decline")}</ActionButton>
              </div>
            ) : null}
          </section>
        );
      })}
      <Split
        main={
          <>
            <Card title={t("work.title")} actions={can("marketplace_work_packages.read") ? seeAll("/marketplace/work-packages", t("work.title")) : null}>
              {active.length ? (
                <ShortList
                  items={active}
                  render={(entry) => {
                    const due = dueOf(entry);
                    const late = Boolean(due) && due < today;
                    const estimate = record(entry.summary).shipment_estimate;
                    return (
                      <Item
                        key={text(entry.id)}
                        title={titleOf(entry.request_id, entry)}
                        sub={
                          <>
                            {joinFacts(company(entry.requester_organization_id), typeof estimate === "number" ? t("shipments", { count: estimate }) : "")}
                            {due ? <span className={late ? "font-medium text-ui-danger" : undefined}> · {late ? t("work.late", { day: format.day(due) }) : t("work.due", { day: format.day(due) })}</span> : null}
                          </>
                        }
                        chip={statusOf(entry.status)}
                        actions={
                          mayFinish && FINISHABLE_WORK.includes(text(entry.status)) ? (
                            <ActionButton size="sm" kind={entry === firstFinish ? "main" : "line"} onClick={() => open({ kind: "finish", work: entry })} data-testid={`${TEST_ID}-complete-${text(entry.id)}`}>{t("work.finish")}</ActionButton>
                          ) : null
                        }
                      />
                    );
                  }}
                />
              ) : (
                <p className="py-2 text-ui-muted">{t("work.empty")}</p>
              )}
            </Card>
            <Card title={t("requests.title")} actions={can("marketplace_requests.read") ? seeAll("/marketplace/requests", t("requests.title")) : null}>
              {openRequests.length ? (
                <ShortList
                  items={openRequests}
                  render={(request) => {
                    const offer = offerByRequest.get(request.id) ?? null;
                    const sent = offer !== null && ["submitted", "countered"].includes(text(offer.status));
                    const price = offer ? priceText(agreedPrice({ offer })) : "";
                    return (
                      <Item
                        key={text(request.id)}
                        title={titleOf(request.id)}
                        sub={requestFacts(request)}
                        chip={
                          sent
                            ? { label: t(offer.status === "countered" ? "requests.countered" : "requests.sent", { price }), tone: offer.status === "countered" ? "warning" : "info" }
                            : { label: t(request.release_state === "private_pool" ? "requests.invited" : "requests.everyone"), tone: "neutral" }
                        }
                        actions={
                          mayOffer ? (
                            <>
                              <ActionButton size="sm" onClick={() => open({ kind: "offer", request, offer })} data-testid={`${TEST_ID}-offer-${text(request.id)}`}>{t(sent ? (offer.status === "countered" ? "requests.answer" : "requests.change") : "requests.offer")}</ActionButton>
                              {sent ? <ActionButton size="sm" kind="quiet" onClick={() => open({ kind: "withdraw", request, offer })}>{t("requests.withdraw")}</ActionButton> : null}
                            </>
                          ) : null
                        }
                      >
                        {text(request.summary) ? <p className="mt-1 text-[13px]"><bdi>{text(request.summary)}</bdi></p> : null}
                        {offer?.status === "countered" && text(offer.message) ? <p className="mt-1 text-[13px] text-ui-muted"><bdi>{text(offer.message)}</bdi></p> : null}
                      </Item>
                    );
                  }}
                />
              ) : (
                <p className="py-2 text-ui-muted">{t("requests.empty")}</p>
              )}
            </Card>
          </>
        }
        side={
          <>
            <Card
              title={t("availability.title")}
              actions={mayPlan ? <ActionButton kind="quiet" size="sm" icon="plus" onClick={() => open({ kind: "availability", window: null })} data-testid={`${TEST_ID}-availability-add`}>{t("availability.add")}</ActionButton> : null}
            >
              {windows.length ? (
                <ShortList
                  items={windows}
                  render={(window) => (
                    <li key={text(window.id)} className="flex min-h-[44px] items-center gap-2 border-t border-ui-border/70 py-2 first:border-t-0">
                      <div className="min-w-0 flex-1">
                        <div><bdi>{windowDay(window)}</bdi></div>
                        <div className="text-[13px] text-ui-subtle"><bdi>{format.time(window.starts_at)}</bdi> – <bdi>{format.time(window.ends_at)}</bdi></div>
                      </div>
                      {capacityChip(window)}
                      {mayPlan ? <ActionButton kind="quiet" size="sm" icon="edit" className="w-11 px-0 md:w-9" aria-label={t("availability.edit", { day: windowDay(window) })} onClick={() => open({ kind: "availability", window })} /> : null}
                    </li>
                  )}
                />
              ) : (
                <p className="py-2 text-ui-muted">{t("availability.empty")}</p>
              )}
            </Card>
            <Card title={t("contracts.title")} actions={can("marketplace_contracts.read") ? seeAll("/marketplace/contracts", t("contracts.title")) : null}>
              {running.length ? (
                <ShortList
                  items={running}
                  render={(contract) => {
                    const title = titleOf(contract.request_id, workByContract.get(contract.id));
                    return (
                      <Item
                        key={text(contract.id)}
                        title={<Link className="underline-offset-4 hover:underline" href={href(`/marketplace/contracts/${text(contract.id)}`)}>{title}</Link>}
                        sub={company(contract.requester_organization_id)}
                        chip={statusOf(contract.status)}
                      />
                    );
                  }}
                />
              ) : (
                <p className="py-2 text-ui-muted">{t("contracts.empty")}</p>
              )}
            </Card>
          </>
        }
      />
      {dialog?.kind === "accept" || dialog?.kind === "decline" ? (
        <ActionDialog
          title={t(`award.${dialog.kind}Title`, { work: titleOf(dialog.award.request_id) })}
          description={
            dialog.kind === "accept"
              ? t("award.acceptText", {
                  price: priceText(agreedPrice({ offer: dialog.offer, award: dialog.award, request: requestById.get(dialog.award.request_id) })) || t("award.agreedPrice"),
                })
              : t("award.declineText")
          }
          submit={t(dialog.kind === "accept" ? "award.accept" : "award.decline")}
          kind={dialog.kind === "accept" ? "main" : "danger"}
          testId={`${TEST_ID}-award-dialog`}
          onClose={() => setDialog(null)}
          onSubmit={() =>
            act(
              () =>
                accepted(createUiClient().marketplaceRespondToAward({
                  awardId: text(dialog.award.id),
                  decision: dialog.kind === "accept" ? "accepted" : "rejected",
                  metadata: { source: "portal.marketplace.provider.award_response" },
                  // What this window showed: another price or a new award since then is refused.
                  expected: typeof dialog.award.award_version === "number"
                    ? { awardVersion: dialog.award.award_version, offerUpdatedAt: text(dialog.offer?.updated_at) || null }
                    : null,
                })),
              t(dialog.kind === "accept" ? "award.accepted" : "award.declined")
            )
          }
        />
      ) : null}
      {dialog?.kind === "offer" ? (
        <OfferDialog request={dialog.request} offer={dialog.offer} title={titleOf(dialog.request.id)} onClose={() => setDialog(null)} send={(call) => act(call, t("offer.done"))} />
      ) : null}
      {dialog?.kind === "withdraw" ? (
        <ActionDialog
          title={t("withdraw.title", { work: titleOf(dialog.request.id) })}
          description={t("withdraw.text")}
          submit={t("requests.withdraw")}
          kind="danger"
          testId={`${TEST_ID}-withdraw`}
          onClose={() => setDialog(null)}
          onSubmit={(form) => act(() => accepted(createUiClient().marketplaceWithdrawOffer({ offerId: text(dialog.offer.id), reason: text(form.get("reason")) || null })), t("withdraw.done"))}
        >
          <Field label={t("withdraw.reason")} optional={t("optional")} htmlFor="withdraw-reason"><textarea name="reason" rows={2} maxLength={500} className={`${fieldClasses} py-2`} /></Field>
        </ActionDialog>
      ) : null}
      {dialog?.kind === "finish" ? (
        <FinishDialog work={dialog.work} title={titleOf(dialog.work.request_id, dialog.work)} contract={contracts.find((contract) => contract.id === dialog.work.contract_id)} onClose={() => setDialog(null)} send={(call) => act(call, t("finish.done"))} />
      ) : null}
      {dialog?.kind === "availability" ? (
        <AvailabilityDialog window={dialog.window} onClose={() => setDialog(null)} send={(call) => act(call, t("availability.done"))} />
      ) : null}
    </>
  );
}

const PROOFS = ["photo", "signature", "otp", "barcode", "id_check"];

/** Typed proof back to what is stored: a word that stands for a known code becomes that code again. */
export function readProof(typed: unknown, codes: unknown[], word: (code: unknown) => string) {
  return splitList(typed).map((entry) => text([...codes, ...PROOFS].find((code) => word(code).toLowerCase() === entry.toLowerCase())) || entry);
}

type Send = (call: () => Promise<unknown>) => Promise<void>;

/** Choices the organization set up, or free text when there are none. */
function useChoices(category: string) {
  return useQuery({ queryKey: ["lookup", category], staleTime: 10 * 60_000, queryFn: () => createUiClient().listLookupValues(category) });
}

function OfferDialog({ request, offer, title, onClose, send }: { request: Json; offer: Json | null; title: string; onClose: () => void; send: Send }) {
  const t = useTranslations("portal.provider");
  const word = useWord();
  const currencies = useChoices("currency");
  const services = useChoices("service_level");
  const bases = useChoices("marketplace_rate_basis");
  const ownCurrency = useSettingText("tenant_currency", "iso_code");
  const loading = ownCurrency.isPending || currencies.isPending || services.isPending || bases.isPending;
  const terms = record(offer?.terms);
  const pricing = record(offer?.pricing);
  const pick = (name: string, label: string, choices: typeof currencies, current: string, required: boolean, freeText: React.InputHTMLAttributes<HTMLInputElement>) => {
    const rows = choices.data ?? [];
    const known = !current || rows.some((row) => row.value === current);
    // A price must never get a currency nobody chose, so that list starts empty when nothing sets it.
    const initial = current || rows.find((row) => row.is_default)?.value || (name === "currency" ? "" : rows[0]?.value);
    return (
      <Field label={label} htmlFor={`offer-${name}`} optional={required ? undefined : t("optional")}>
        {rows.length ? (
          <select name={name} required={required} defaultValue={initial} className={fieldClasses}>
            {initial ? null : <option value="">{t("offer.choose")}</option>}
            {known ? null : <option value={current}>{word(current)}</option>}
            {rows.map((row) => <option key={row.value} value={row.value}>{word(row.value) === row.value.replace(/[_-]+/g, " ") ? row.label : word(row.value)}</option>)}
          </select>
        ) : (
          <input name={name} required={required} defaultValue={current} className={fieldClasses} {...freeText} />
        )}
      </Field>
    );
  };
  if (loading) {
    return (
      <ActionDialog title={t("offer.title", { work: title })} submit={t("offer.send")} testId={`${TEST_ID}-offer-dialog`} onClose={onClose} onSubmit={async () => { throw new FormProblem(t("offer.wait")); }}>
        <LoadingBlock />
      </ActionDialog>
    );
  }
  return (
    <ActionDialog
      title={t("offer.title", { work: title })}
      submit={t("offer.send")}
      testId={`${TEST_ID}-offer-dialog`}
      onClose={onClose}
      onSubmit={async (form) => {
        const amount = parseAmount(form.get("amount"));
        if (amount === null || amount <= 0) throw new FormProblem(t("offer.badPrice"));
        const currency = text(form.get("currency")).toUpperCase();
        if (!/^[A-Z]{3}$/.test(currency)) throw new FormProblem(t("offer.badCurrency"));
        const basis = text(form.get("basis"));
        const service = text(form.get("service"));
        const proof = readProof(form.get("proof"), [terms.proof_requirements].flat(), word);
        const notes = text(form.get("notes"));
        const next = (current: Json, patch: Json) => Object.fromEntries(Object.entries({ ...current, ...patch }).filter(([, value]) => value !== undefined));
        await send(() =>
          accepted(createUiClient().marketplaceSubmitOffer({
            requestId: text(request.id),
            message: text(form.get("message")) || null,
            terms: next(terms, { service_level: service || undefined, proof_requirements: proof.length ? proof : undefined, notes: notes || undefined }),
            pricing: next(pricing, { amount, currency, rate_basis: basis || undefined }),
            metadata: { source: "portal.marketplace.provider.offer" },
          }))
        );
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label={t("offer.price")} htmlFor="offer-amount"><input name="amount" required inputMode="decimal" autoComplete="off" defaultValue={pricing.amount === undefined ? "" : String(pricing.amount)} className={fieldClasses} /></Field>
        {pick("currency", t("offer.currency"), currencies, text(pricing.currency) || text(record(request.request_details).currency) || ownCurrency.value, true, { maxLength: 3, autoCapitalize: "characters" })}
        {pick("basis", t("offer.basis"), bases, text(pricing.rate_basis), Boolean(bases.data?.length), { placeholder: t("offer.basisExample") })}
        {pick("service", t("offer.service"), services, text(terms.service_level), Boolean(services.data?.length), {})}
      </div>
      <Field label={t("offer.message")} optional={t("optional")} htmlFor="offer-message"><textarea name="message" rows={2} maxLength={1000} defaultValue={offer?.status === "countered" ? "" : text(offer?.message)} className={`${fieldClasses} py-2`} /></Field>
      <Field label={t("offer.proof")} optional={t("optional")} hint={t("offer.proofHint")} htmlFor="offer-proof"><input name="proof" defaultValue={[terms.proof_requirements].flat().map(word).filter(Boolean).join(t("comma"))} className={fieldClasses} /></Field>
      <Field label={t("offer.notes")} optional={t("optional")} htmlFor="offer-notes"><textarea name="notes" rows={2} maxLength={1000} defaultValue={text(terms.notes)} className={`${fieldClasses} py-2`} /></Field>
    </ActionDialog>
  );
}

function FinishDialog({ work, title, contract, onClose, send }: { work: Json; title: string; contract: Json | undefined; onClose: () => void; send: Send }) {
  const t = useTranslations("portal.provider");
  const word = useWord();
  const asked = [record(contract?.terms).proof_requirements].flat().map(text).filter(Boolean);
  const score = (name: string, label: string, best: string) => (
    <Field label={label} htmlFor={`finish-${name}`}>
      <select name={name} defaultValue="5" className={fieldClasses}>
        {SCORES.map((value) => <option key={value} value={value}>{value === "5" ? best : value}</option>)}
      </select>
    </Field>
  );
  return (
    <ActionDialog
      title={t("finish.title", { work: title })}
      description={contract?.settlement_mode_key === "auto_recorded_internal" ? t("finish.textPaid") : t("finish.text")}
      submit={t("finish.submit")}
      testId={`${TEST_ID}-complete-dialog`}
      onClose={onClose}
      onSubmit={(form) => {
        const proof = readProof(form.get("proof"), asked, word);
        const notes = text(form.get("notes"));
        return send(() =>
          accepted(createUiClient().marketplaceCompleteWorkPackage({
            workPackageId: text(work.id),
            proof: {
              proof_quality: Number(form.get("quality")),
              feedback_score: Number(form.get("feedback")),
              ...(proof.length ? { proof_requirements: proof } : {}),
              ...(notes ? { notes } : {}),
            },
            metadata: { source: "portal.marketplace.provider.complete" },
          }))
        );
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        {score("quality", t("finish.quality"), t("finish.qualityBest"))}
        {score("feedback", t("finish.feedback"), t("finish.feedbackBest"))}
      </div>
      <Field label={t("finish.proof")} hint={t("offer.proofHint")} optional={t("optional")} htmlFor="finish-proof"><input name="proof" defaultValue={asked.map(word).join(t("comma"))} className={fieldClasses} /></Field>
      <Field label={t("finish.note")} optional={t("optional")} htmlFor="finish-note"><textarea name="notes" rows={2} maxLength={1000} className={`${fieldClasses} py-2`} /></Field>
    </ActionDialog>
  );
}

function AvailabilityDialog({ window: current, onClose, send }: { window: Json | null; onClose: () => void; send: Send }) {
  const t = useTranslations("portal.provider");
  const { timeZone } = usePortal();
  // The same id on every try, so a second try after a lost answer changes the entry instead of adding another.
  const [id] = React.useState(() => text(current?.id) || crypto.randomUUID());
  const capacity = record(current?.capacity);
  return (
    <ActionDialog
      title={t(current ? "availability.editTitle" : "availability.addTitle")}
      submit={t("availability.save")}
      testId={`${TEST_ID}-availability`}
      onClose={onClose}
      onSubmit={async (form) => {
        const startsAt = wallTimeToIso(String(form.get("starts") ?? ""), timeZone);
        const endsAt = wallTimeToIso(String(form.get("ends") ?? ""), timeZone);
        if (!startsAt || !endsAt || endsAt <= startsAt) throw new FormProblem(t("availability.badTimes"));
        const count = (name: string) => {
          const typed = text(form.get(name));
          const value = typed ? parseAmount(typed) : null;
          if (typed && (value === null || !Number.isInteger(value))) throw new FormProblem(t("availability.badCount"));
          return value;
        };
        const next = { ...capacity };
        for (const name of ["shipments", "vehicles"]) {
          const value = count(name);
          if (value === null) delete next[name];
          else next[name] = value;
        }
        await send(() =>
          accepted(createUiClient().marketplaceAvailabilityUpsert({
            availabilityId: id,
            startsAt,
            endsAt,
            availabilityStatus: text(form.get("status")),
            capacity: next,
            metadata: { source: "portal.marketplace.provider.availability" },
          }))
        );
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label={t("availability.starts")} htmlFor="availability-starts"><input type="datetime-local" name="starts" required defaultValue={isoToWallTime(current?.starts_at, timeZone)} className={fieldClasses} /></Field>
        <Field label={t("availability.ends")} htmlFor="availability-ends"><input type="datetime-local" name="ends" required defaultValue={isoToWallTime(current?.ends_at, timeZone)} className={fieldClasses} /></Field>
        <TypedTimeNote className="sm:col-span-2" />
        <Field label={t("availability.status")} htmlFor="availability-status">
          <select name="status" defaultValue={text(current?.availability_status) || "available"} className={fieldClasses}>
            {["available", "unavailable", "reserved"].map((value) => <option key={value} value={value}>{t(`availability.${value}`)}</option>)}
          </select>
        </Field>
        <Field label={t("availability.shipments")} optional={t("optional")} htmlFor="availability-shipments"><input name="shipments" inputMode="numeric" defaultValue={capacity.shipments === undefined ? "" : String(capacity.shipments)} className={fieldClasses} /></Field>
        <Field label={t("availability.vehicles")} optional={t("optional")} htmlFor="availability-vehicles"><input name="vehicles" inputMode="numeric" defaultValue={capacity.vehicles === undefined ? "" : String(capacity.vehicles)} className={fieldClasses} /></Field>
      </div>
    </ActionDialog>
  );
}
