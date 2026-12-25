"use client";

import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { ActionButton, ActionLink, Chip, Facts, Field, fieldClasses, PageHead, Screen, type Tone } from "../../../_kit";
import { useFormat, usePortal, Workbench } from "../../../_kit/client";
import { listAll, unique } from "../../_partner/queries";
import { accepted, isolate, OPEN_REQUEST, poolAnswer, record, records, RefusedError, text, type Json, type PoolAnswer } from "../../_partner/records";
import { ActionDialog, DoneNotice, NoAccess, ReadFailed } from "../../_partner/shared";

const ANSWER_TONES: Record<PoolAnswer, Tone> = {
  notSent: "neutral",
  waiting: "warning",
  offer: "info",
  won: "success",
  declined: "danger",
  noOffer: "neutral",
};
/** The server changes a pool only while the request can still collect offers. */
const CHANGEABLE = ["draft", ...OPEN_REQUEST];

type PoolRow = Json & { answer: PoolAnswer | null };
type Dialog = { kind: "invite" } | { kind: "remove"; row: PoolRow };

export function PoolList() {
  const t = useTranslations("portal.contracts.pools");
  const common = useTranslations("portal.contracts");
  const { can, href, organization, scopeType } = usePortal();
  const format = useFormat();
  const cache = useQueryClient();
  const [dialog, setDialog] = React.useState<Dialog | null>(null);
  const [done, setDone] = React.useState("");
  const allowed = can("marketplace_requests.read");
  const mayChange = can("marketplace_requests.write") && scopeType !== "platform";
  const mayInvite = mayChange && can("marketplace_participants.read");
  const queryKey = ["marketplace-pools", organization?.id];

  const pools = useQuery({
    queryKey,
    enabled: allowed,
    queryFn: async () => {
      const workspace = await accepted(createUiClient().marketplacePrivatePoolsWorkspace());
      const visible = records(record(workspace).private_pools);
      const offers =
        visible.length && can("marketplace_offers.read")
          ? await listAll("marketplace_offers", { request_id: unique(visible.map((row) => row.request_id)).slice(0, 200) }).catch(() => null)
          : null;
      const answers = new Map((offers?.rows ?? []).map((offer) => [`${text(offer.request_id)}:${text(offer.supplier_organization_id)}`, offer.status]));
      const checked = new Set(unique(visible.map((row) => row.request_id)).slice(0, 200));
      return visible.map((row): PoolRow => ({
        ...row,
        answer:
          offers && !offers.capped && checked.has(text(row.request_id))
            ? poolAnswer(row.status, answers.get(`${text(row.request_id)}:${text(row.supplier_organization_id)}`))
            : null,
      }));
    },
  });

  const mine = (row: PoolRow) => row.requester_organization_id === organization?.id;
  const partner = (row: PoolRow) => text(row.supplier_organization_name) || t("unknownPartner");
  const request = (row: PoolRow) => text(row.request_title) || t("untitledRequest");
  const answer = (row: PoolRow) => (row.answer ? { label: t(`answers.${row.answer}`), tone: ANSWER_TONES[row.answer] } : { label: t("answers.unknown"), tone: "neutral" as const });
  const finish = async (message: string) => {
    setDialog(null);
    setDone(message);
    await cache.invalidateQueries({ queryKey });
  };
  const answers = Object.keys(ANSWER_TONES) as PoolAnswer[];

  return (
    <Screen data-testid="portal-marketplace-private-pools-ready">
      <PageHead
        title={t("title")}
        actions={allowed && mayInvite ? <ActionButton kind="main" icon="plus" onClick={() => { setDone(""); setDialog({ kind: "invite" }); }} data-testid="portal-marketplace-private-pools-invite">{t("invite")}</ActionButton> : null}
      />
      <DoneNotice message={done} onClose={() => setDone("")} testId="portal-marketplace-private-pools-done" />
      {!allowed ? (
        <NoAccess>{t("noAccess")}</NoAccess>
      ) : (
        <Workbench<PoolRow>
          id="marketplace-pools"
          label={t("title")}
          source={{ rows: pools.data ?? [], loading: pools.isPending, error: pools.error, onRetry: () => void pools.refetch() }}
          rowId={(row) => `${text(row.request_id)}.${text(row.supplier_organization_id)}`}
          title={partner}
          status={answer}
          sub={request}
          subEnd={(row) => format.date(row.created_at)}
          views={[
            { key: "all", label: common("views.all") },
            { key: "offer", label: t("views.offer"), match: (row) => row.answer === "offer" || row.answer === "won" },
            { key: "waiting", label: t("views.waiting"), match: (row) => row.answer === "waiting" },
            { key: "declined", label: t("views.declined"), match: (row) => row.answer === "declined" },
          ]}
          filters={[{ key: "answer", label: t("columns.answer"), options: answers.map((value) => ({ value, label: t(`answers.${value}`) })) }]}
          groups={["request_title", "supplier_organization_name", "answer"]}
          columns={[
            { key: "supplier_organization_name", label: t("columns.partner"), sortable: true, value: partner },
            { key: "request_title", label: t("columns.request"), sortable: true, value: request },
            { key: "requester_organization_name", label: t("columns.postedBy"), sortable: true, hidden: true },
            { key: "answer", label: t("columns.answer"), sortable: true, value: (row) => answer(row).label, cell: (row) => <Chip tone={answer(row).tone}>{answer(row).label}</Chip> },
            { key: "created_at", label: t("columns.created"), sortable: true, value: (row) => text(row.created_at), cell: (row) => format.date(row.created_at) },
          ]}
          panel={(row) => (
            <>
              <Facts
                items={[
                  { label: t("columns.request"), value: request(row) },
                  { label: t("columns.postedBy"), value: text(row.requester_organization_name) },
                  { label: t("columns.created"), value: format.date(row.created_at) },
                ].filter((item) => item.value)}
              />
              <div className="flex flex-wrap gap-2">
                <ActionLink href={href(`/marketplace/requests/${text(row.request_id)}`)}>{t("openRequest")}</ActionLink>
                {mayChange && mine(row) && CHANGEABLE.includes(text(row.status)) ? (
                  <ActionButton kind="quiet" icon="x" onClick={() => { setDone(""); setDialog({ kind: "remove", row }); }}>{t("remove")}</ActionButton>
                ) : null}
              </div>
            </>
          )}
          empty={t("empty")}
          testId="portal-marketplace-private-pools-table"
        />
      )}
      {dialog?.kind === "invite" ? <InviteDialog onClose={() => setDialog(null)} onDone={(message) => void finish(message)} /> : null}
      {dialog?.kind === "remove" ? (
        <ActionDialog
          title={t("removeTitle", { partner: isolate(partner(dialog.row)) })}
          description={t("removeText", { request: isolate(request(dialog.row)) })}
          submit={t("remove")}
          kind="danger"
          testId="portal-marketplace-private-pools-remove"
          onClose={() => setDialog(null)}
          onSubmit={async () => {
            await changePool(text(dialog.row.request_id), (pool) => pool.filter((id) => id !== dialog.row.supplier_organization_id));
            void finish(t("removed", { partner: isolate(partner(dialog.row)) }));
          }}
        />
      ) : null}
    </Screen>
  );
}

/** A pool is saved whole: when someone else saved it first, the change is made again on their list. */
async function changePool(requestId: string, change: (pool: string[]) => string[]) {
  const client = createUiClient();
  for (let attempt = 1; ; attempt += 1) {
    const request = record(record(await accepted(client.marketplaceRequestWorkspace({ requestId }))).request);
    const saved = request.private_pool;
    const pool = Array.isArray(saved) ? saved.filter((id): id is string => typeof id === "string") : [];
    try {
      await accepted(
        client.marketplacePrivatePoolUpsert({
          requestId,
          privatePool: change(pool),
          expectedUpdatedAt: text(request.updated_at) || null,
          metadata: { source: "portal.marketplace.private_pools" },
        })
      );
      return;
    } catch (error) {
      if (attempt === 3 || !(error instanceof RefusedError) || error.code !== "request_changed") throw error;
    }
  }
}

function InviteDialog({ onClose, onDone }: { onClose: () => void; onDone: (message: string) => void }) {
  const t = useTranslations("portal.contracts.pools");
  const { organization } = usePortal();
  const choices = useQuery({
    queryKey: ["marketplace-pool-choices", organization?.id],
    queryFn: async () => {
      const [requests, partners] = await Promise.all([
        listAll("marketplace_requests", { requester_organization_id: organization?.id ?? "", status: CHANGEABLE }),
        listAll("marketplace_participants", { status: "approved" }),
      ]);
      return {
        requests: requests.rows.filter((row) => row.status === "draft" || row.release_state === "private_pool"),
        partners: partners.rows.filter((row) => row.organization_id && row.organization_id !== organization?.id),
      };
    },
  });
  const { requests = [], partners = [] } = choices.data ?? {};
  const ready = requests.length > 0 && partners.length > 0;
  if (choices.isError || (choices.isSuccess && !ready)) {
    return (
      <ActionDialog title={t("invite")} submit={t("close")} kind="line" testId="portal-marketplace-private-pools-invite-dialog" onClose={onClose} onSubmit={async () => onClose()}>
        {choices.isError ? (
          <ReadFailed error={choices.error} onRetry={() => void choices.refetch()}>{t("choicesFailed")}</ReadFailed>
        ) : (
          <p>{requests.length ? t("noPartners") : t("noRequests")}</p>
        )}
      </ActionDialog>
    );
  }
  return (
    <ActionDialog
      title={t("invite")}
      submit={t("invite")}
      testId="portal-marketplace-private-pools-invite-dialog"
      onClose={onClose}
      onSubmit={async (data) => {
        const partnerId = text(data.get("partner"));
        await changePool(text(data.get("request")), (pool) => (pool.includes(partnerId) ? pool : [...pool, partnerId]));
        const chosen = partners.find((row) => row.organization_id === partnerId);
        onDone(t("invited", { partner: isolate(text(chosen?.display_name) || text(chosen?.legal_name)) }));
      }}
    >
      <Field label={t("columns.request")} htmlFor="pool-request">
        <select name="request" required disabled={choices.isPending} className={fieldClasses}>
          {requests.map((row) => <option key={text(row.id)} value={text(row.id)}>{text(row.title) || t("untitledRequest")}</option>)}
        </select>
      </Field>
      <Field label={t("columns.partner")} htmlFor="pool-partner">
        <select name="partner" required disabled={choices.isPending} className={fieldClasses}>
          {partners.map((row) => <option key={text(row.id)} value={text(row.organization_id)}>{text(row.display_name) || text(row.legal_name)}</option>)}
        </select>
      </Field>
    </ActionDialog>
  );
}
