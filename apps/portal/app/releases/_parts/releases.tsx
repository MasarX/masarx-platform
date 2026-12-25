"use client";

import * as React from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { createUiClient, type UiRelease } from "@masarx/api";
import { formatUiError } from "@masarx/ui/client";
import { ActionButton, Blank, Card, Chip, Notice, PageHead, Pulse, Screen, type Tone } from "../../_kit";
import { useFormat } from "../../_kit/client";

const PAGE_SIZE = 20;

const KIND_TONES: Record<string, Tone> = { new: "success", improved: "info", security: "warning", action: "danger" };

/** Published versions, newest first. The server decides which changes this person gets. */
export function Releases() {
  const t = useTranslations("portal.releases");
  const kit = useTranslations("portal.kit.list");
  const arabic = useLocale().startsWith("ar");
  const format = useFormat();
  // Opening the page marks everything as seen, so a refetch would drop the unread chips while the person reads.
  const list = useInfiniteQuery({
    queryKey: ["portal-releases"],
    queryFn: ({ pageParam }) => createUiClient().listReleases({ limit: PAGE_SIZE, offset: pageParam }),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => {
      const loaded = pages.reduce((count, page) => count + page.releases.length, 0);
      return last.releases.length && loaded < last.total ? loaded : undefined;
    },
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  const loaded = list.isSuccess;
  const marked = React.useRef(false);
  React.useEffect(() => {
    if (!loaded || marked.current) return;
    marked.current = true;
    // If this fails the chips simply come back on the next visit.
    createUiClient().markReleasesSeen().catch(() => undefined);
  }, [loaded]);

  const releases = list.data?.pages.flatMap((page) => page.releases) ?? [];
  const seenAt = list.data?.pages[0]?.seen_at ?? null;
  // On a first visit only the latest version counts as unread, not the whole history.
  const unread = (release: UiRelease, index: number) =>
    seenAt ? new Date(release.published_at).getTime() > new Date(seenAt).getTime() : index === 0;
  const word = (group: "kinds" | "areas", value: string) => {
    const key = `${group}.${value}`;
    return t.has(key) ? t(key) : value.replace(/_/g, " ");
  };

  return (
    <Screen narrow data-testid="portal-releases-ready">
      <PageHead title={t("title")} />
      {list.isPending ? (
        <Card role="status" aria-label={kit("loading")}>
          <div className="flex flex-col gap-4">
            {["w-1/3", "w-4/5", "w-2/3"].map((width) => <Pulse key={width} className={`h-4 ${width}`} />)}
          </div>
        </Card>
      ) : list.isError && !releases.length ? (
        <Notice tone="danger" role="alert" actions={<ActionButton size="sm" icon="refresh" busy={list.isFetching} onClick={() => void list.refetch()}>{kit("retry")}</ActionButton>}>
          {formatUiError(list.error, t("failed"))}
        </Notice>
      ) : !releases.length ? (
        <Card><Blank>{t("none")}</Blank></Card>
      ) : (
        <>
          {releases.map((release, index) => {
            const summary = arabic ? release.summary_ar : release.summary;
            return (
              <Card key={release.id} data-testid="portal-release">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="min-w-0 break-words text-base font-semibold">{arabic ? release.title_ar : release.title}</h2>
                  {unread(release, index) ? <Chip tone="info">{t("unread")}</Chip> : null}
                </div>
                <p className="mt-0.5 text-[13px] text-ui-subtle">
                  <bdi className="font-mono">{release.version}</bdi> · <bdi>{format.date(release.published_at)}</bdi>
                </p>
                {summary ? <p className="mt-2 whitespace-pre-line break-words text-ui-muted">{summary}</p> : null}
                <ul className="mt-3 divide-y divide-ui-border/60 border-t border-ui-border/60">
                  {release.changes.map((change, position) => {
                    const body = arabic ? change.body_ar : change.body;
                    return (
                      <li key={position} className="py-3 last:pb-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <Chip tone={KIND_TONES[change.kind] ?? "neutral"}>{word("kinds", change.kind)}</Chip>
                          <h3 className="min-w-0 break-words font-medium">{arabic ? change.title_ar : change.title}</h3>
                          <span className="text-[13px] text-ui-subtle">{word("areas", change.area)}</span>
                        </div>
                        {body ? <p className="mt-1 whitespace-pre-line break-words text-ui-muted">{body}</p> : null}
                      </li>
                    );
                  })}
                </ul>
              </Card>
            );
          })}
          {list.isFetchNextPageError ? <Notice tone="danger" role="alert">{formatUiError(list.error, t("failed"))}</Notice> : null}
          {list.hasNextPage ? (
            <ActionButton className="self-center" busy={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>{t("older")}</ActionButton>
          ) : null}
        </>
      )}
    </Screen>
  );
}
