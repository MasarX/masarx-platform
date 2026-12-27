// The views one list offers, and the changes a person can make to them.
import { useCallback } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import * as source from './data-source/saved-views';
import type { SavedListView, SavedListViews, SavedViewChange } from './data-source/saved-views';

export type { SavedListView } from './data-source/saved-views';

/** One key per kind of list: a list inside one record (`branch_zones_<id>`) shares its views with the others. */
export function savedViewListKey(viewKey: string): string {
  const kind = viewKey
    .replace(/[_.:-]?[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, '')
    .toLowerCase()
    .replace(/[^a-z0-9_.:-]+/g, '_')
    .slice(0, 100);
  return `console:${kind}`;
}

export interface SavedViews {
  /** Null until the server answered, and for as long as it does not. A list then keeps its views in this browser. */
  data: SavedListViews | null;
  save: (change: SavedViewChange) => Promise<SavedListView>;
  remove: (viewId: string) => Promise<void>;
  setDefault: (viewId: string | null) => Promise<void>;
}

export function useSavedViews(viewKey: string | undefined): SavedViews {
  const client = useQueryClient();
  const listKey = savedViewListKey(viewKey ?? '');
  const query = useQuery({
    queryKey: ['saved_views', listKey],
    queryFn: () => source.listSavedViews(listKey),
    enabled: Boolean(viewKey),
    staleTime: 5 * 60_000,
    retry: false,
  });

  const keep = useCallback(
    (change: (current: SavedListViews) => SavedListViews) =>
      client.setQueryData<SavedListViews>(['saved_views', listKey], (current) => current && change(current)),
    [client, listKey],
  );
  const save = useCallback(
    async (change: SavedViewChange) => {
      const saved = await source.saveListView(listKey, change);
      keep((current) => {
        const at = current.views.findIndex((view) => view.id === saved.id);
        const views = [...current.views];
        // A view someone else stopped being able to share is gone for everybody but its owner.
        if (!saved.is_own && !saved.is_shared) views.splice(at, at < 0 ? 0 : 1);
        else views.splice(at < 0 ? views.length : at, at < 0 ? 0 : 1, saved);
        return { ...current, views };
      });
      return saved;
    },
    [keep, listKey],
  );
  const remove = useCallback(
    async (viewId: string) => {
      await source.deleteListView(viewId);
      keep((current) => ({
        ...current,
        views: current.views.filter((view) => view.id !== viewId),
        default_view_id: current.default_view_id === viewId ? null : current.default_view_id,
      }));
    },
    [keep],
  );
  const setDefault = useCallback(
    async (viewId: string | null) => {
      await source.setDefaultListView(listKey, viewId);
      keep((current) => ({ ...current, default_view_id: viewId }));
    },
    [keep, listKey],
  );

  return { data: query.data ?? null, save, remove, setDefault };
}

const FAILURES = {
  saved_view_name_taken: 'savedViews.failed.nameTaken',
  saved_view_name_invalid: 'savedViews.failed.nameInvalid',
  saved_view_too_large: 'savedViews.failed.tooLarge',
  saved_view_limit: 'savedViews.failed.limit',
  saved_view_share_denied: 'savedViews.failed.shareDenied',
  saved_view_not_found: 'savedViews.failed.gone',
  saved_view_not_owner: 'savedViews.failed.notOwner',
} as const;

/** The message key for a refused change. */
export function savedViewFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  const code = Object.keys(FAILURES).find((entry) => message.includes(entry)) as
    keyof typeof FAILURES | undefined;
  return code ? FAILURES[code] : 'savedViews.failed.other';
}
