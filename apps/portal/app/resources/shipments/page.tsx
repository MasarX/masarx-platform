import { Suspense } from "react";
import { hasCapability, resolveCapabilitySet } from "@masarx/ui";
import { ActionLink, Blank, Card, PageHead, Screen } from "../../_kit";
import { portalPage } from "../../_kit/portal-page";
import {
  ContentsCards,
  HistoryCard,
  LatestUpdate,
  PrintLabel,
  ProofCard,
  SkeletonCard,
} from "./_parts/shipment-cards";
import {
  readContents,
  readHistory,
  readProof,
  readShipment,
} from "./_parts/shipment-data";
import { ShipmentDetail } from "./_parts/shipment-detail";
import { ShipmentList } from "./_parts/shipment-list";
import { listSearch } from "./_parts/shipment-source";

type PageProps = {
  searchParams: Record<string, string | string[] | undefined>;
};

const one = (value: string | string[] | undefined) =>
  (Array.isArray(value) ? value[0] : value)?.trim() ?? "";

async function History({ id }: { id: string }) {
  return <HistoryCard history={await readHistory(id)} />;
}

async function Latest({ id }: { id: string }) {
  return <LatestUpdate history={await readHistory(id)} />;
}

async function Label({ id }: { id: string }) {
  return <PrintLabel labels={(await readContents(id)).labels} />;
}

async function Proof({ id }: { id: string }) {
  return <ProofCard id={id} proof={await readProof(id)} />;
}

async function Contents({ id, shown }: { id: string; shown: string }) {
  return <ContentsCards {...await readContents(id)} shown={shown} />;
}

export default portalPage<PageProps>(
  async ({ me, locale, safeBasePath, t: translate }, { searchParams }) => {
    const t = (key: string) => translate(`portal.shipment.${key}`);
    const id = one(searchParams.id);
    if (!id || one(searchParams.detail_open) === "0") {
      if (hasCapability(resolveCapabilitySet(me?.capabilities ?? []), "shipments.read")) return <ShipmentList />;
      return (
        <Screen data-testid="portal-resource-blocked">
          <PageHead title={translate("portal.shipments.title")} />
          <Card>
            <Blank>{t("problem.denied")}</Blank>
          </Card>
        </Screen>
      );
    }

    const list = `${safeBasePath ?? ""}/resources/shipments`;
    const query = new URLSearchParams(
      Object.entries(searchParams).flatMap(([key, value]) =>
        one(value) ? [[key, one(value)]] : [],
      ),
    );
    const back = {
      href: `${list}${listSearch(query.toString())}`,
      label: t("back"),
    };
    // An id the server cannot read as one is the same to the person as a shipment that is not there.
    const core = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)
      ? await readShipment(id, me, locale)
      : { state: "missing" as const };

    if (core.state !== "ready") {
      const action =
        core.state === "failed" ? (
          <ActionLink href={`${list}?${query}`} icon="refresh">
            {t("problem.retry")}
          </ActionLink>
        ) : core.state === "expired" ? (
          <ActionLink href={`${safeBasePath ?? ""}/signin`} kind="main">
            {t("problem.signIn")}
          </ActionLink>
        ) : (
          <ActionLink href={back.href}>{t("problem.back")}</ActionLink>
        );
      return (
        <Screen data-testid="portal-resource-ready">
          <PageHead back={back} title={t("problem.title")} />
          <Card data-testid={`portal-resource-detail-${core.state}`}>
            <Blank action={action}>
              <p role="alert">{t(`problem.${core.state}`)}</p>
              {core.state === "failed" && core.message ? (
                <p className="mt-1 text-[13px] text-ui-subtle">
                  {core.message}
                </p>
              ) : null}
            </Blank>
          </Card>
        </Screen>
      );
    }

    return (
      <ShipmentDetail
        id={id}
        core={core}
        latest={
          <Suspense key={`latest-${id}`} fallback={null}>
            <Latest id={id} />
          </Suspense>
        }
        label={
          <Suspense key={`label-${id}`} fallback={null}>
            <Label id={id} />
          </Suspense>
        }
        history={
          <Suspense key={`history-${id}`} fallback={<SkeletonCard />}>
            <History id={id} />
          </Suspense>
        }
        proof={
          <Suspense key={`proof-${id}`} fallback={null}>
            <Proof id={id} />
          </Suspense>
        }
        contents={
          <Suspense key={`contents-${id}`} fallback={<SkeletonCard />}>
            <Contents
              id={id}
              shown={String(core.shipment.client_reference_number ?? "").trim()}
            />
          </Suspense>
        }
      />
    );
  },
);
