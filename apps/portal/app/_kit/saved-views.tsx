"use client";

import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import {
  createUiClient,
  type UiSavedView,
  type UiSavedViewChange,
  type UiSavedViews,
} from "@masarx/api";
import {
  Dropdown,
  DropdownContent,
  DropdownItem,
  DropdownTrigger,
} from "@masarx/ui/client";
import { Icon } from "./icons";
import { parsePrefs, type ListPrefs, type SavedView } from "./workbench-state";

/** A view kept with the person's account, so it follows them to another device and can be shared. */
export type StoredView = SavedView & {
  id: string;
  isOwn: boolean;
  isShared: boolean;
  isDefault: boolean;
  owner: string;
  /** Columns, row height and grouping. */
  layout: ListPrefs;
};

type Problem =
  "nameTaken" | "limit" | "tooLarge" | "shareDenied" | "gone" | "other";

/** Saved views are optional. A stalled capability-gated read must fall back to browser views. */
export const SAVED_VIEWS_REQUEST_TIMEOUT_MS = 10_000;

const PROBLEMS: [string, Problem][] = [
  ["saved_view_name_taken", "nameTaken"],
  ["saved_view_limit", "limit"],
  ["saved_view_too_large", "tooLarge"],
  ["saved_view_share_denied", "shareDenied"],
  ["saved_view_not_found", "gone"],
];

function toStored(view: UiSavedView, defaultId: string | null): StoredView {
  const config = view.config ?? {};
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  const sort = config.sort as SavedView["sort"] | undefined;
  const filters = Object.entries(
    typeof config.filters === "object" && config.filters ? config.filters : {},
  );
  const { hidden, density, group } = parsePrefs(JSON.stringify(config));
  return {
    id: view.id,
    name: view.name,
    view: text(config.view),
    q: text(config.q),
    filters: Object.fromEntries(
      filters.filter(([, values]) => Array.isArray(values)),
    ) as SavedView["filters"],
    sort:
      sort && typeof sort.key === "string"
        ? {
            key: sort.key,
            direction: sort.direction === "desc" ? "desc" : "asc",
          }
        : null,
    isOwn: view.is_own,
    isShared: view.is_shared,
    isDefault: view.id === defaultId,
    owner: view.owner_name ?? "",
    layout: { hidden, density, group },
  };
}

export type SavedViews = ReturnType<typeof useSavedViews>;

/** `ready` stays false when the server cannot answer; the list then keeps its views in this browser. */
export function useSavedViews(id: string) {
  const listKey = `portal:${id
    .toLowerCase()
    .replace(/[^a-z0-9_.:-]+/g, "_")
    .slice(0, 100)}`;
  const queryKey = ["portal-saved-views", listKey];
  const client = useQueryClient();
  const [problem, setProblem] = React.useState<Problem | null>(null);
  const query = useQuery<UiSavedViews>({
    queryKey,
    queryFn: ({ signal }) =>
      createUiClient().savedViews(listKey, {
        signal,
        timeoutMs: SAVED_VIEWS_REQUEST_TIMEOUT_MS,
      }),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const views = React.useMemo(
    () =>
      (query.data?.views ?? []).map((view) =>
        toStored(view, query.data?.default_view_id ?? null),
      ),
    [query.data],
  );

  const run = async (change: () => Promise<unknown>): Promise<boolean> => {
    setProblem(null);
    try {
      await change();
    } catch (error) {
      const message = String(
        (error as { message?: unknown } | null)?.message ?? "",
      );
      setProblem(
        PROBLEMS.find(([code]) => message.includes(code))?.[1] ?? "other",
      );
      return false;
    }
    await client.invalidateQueries({ queryKey });
    return true;
  };

  return {
    ready: query.isSuccess,
    views,
    canShare: query.data?.can_share === true,
    problem,
    save: (change: UiSavedViewChange) =>
      run(() =>
        createUiClient().saveView(listKey, change, {
          timeoutMs: SAVED_VIEWS_REQUEST_TIMEOUT_MS,
        }),
      ),
    remove: (viewId: string) =>
      run(() =>
        createUiClient().deleteView(viewId, {
          timeoutMs: SAVED_VIEWS_REQUEST_TIMEOUT_MS,
        }),
      ),
    setDefault: (viewId: string | null) =>
      run(() =>
        createUiClient().setDefaultView(listKey, viewId, {
          timeoutMs: SAVED_VIEWS_REQUEST_TIMEOUT_MS,
        }),
      ),
  };
}

/** What a person can do with the view that is open. */
export function SavedViewMenu({
  views,
  view,
  onUpdate,
}: {
  views: SavedViews;
  view: StoredView;
  onUpdate: () => void;
}) {
  const t = useTranslations("portal.kit.list");
  const item = (key: string, text: string, pick: () => void) => (
    <DropdownItem
      key={key}
      className="min-h-[44px] md:min-h-[34px]"
      onSelect={pick}
    >
      {text}
    </DropdownItem>
  );
  return (
    <Dropdown>
      <DropdownTrigger asChild>
        <button
          type="button"
          aria-label={t("viewOptions", { name: view.name })}
          className="inline-flex h-11 w-8 items-center justify-center rounded-md hover:bg-ui-highlight focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ui-accent md:h-7 md:w-7"
        >
          <Icon name="chevronDown" size={13} />
        </button>
      </DropdownTrigger>
      <DropdownContent align="end">
        {view.isOwn ? null : (
          <p className="px-3 pb-1 pt-2 text-xs text-ui-subtle">
            {t("sharedBy", { name: view.owner || t("colleague") })}
          </p>
        )}
        {view.isOwn ? item("update", t("updateView"), onUpdate) : null}
        {views.canShare && (view.isOwn || view.isShared)
          ? item(
              "share",
              t(view.isShared ? "stopSharing" : "shareView"),
              () =>
                void views.save({ view_id: view.id, shared: !view.isShared }),
            )
          : null}
        {item(
          "default",
          t(view.isDefault ? "clearDefault" : "makeDefault"),
          () => void views.setDefault(view.isDefault ? null : view.id),
        )}
        {view.isOwn
          ? item("delete", t("deleteView"), () => void views.remove(view.id))
          : null}
      </DropdownContent>
    </Dropdown>
  );
}
