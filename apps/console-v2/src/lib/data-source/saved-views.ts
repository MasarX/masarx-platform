// Saved list views: a person's own, the ones shared with them, and the ones published through settings.
import { liveRpc, objectRecord, sleep } from '../data-source';

export interface SavedListView {
  id: string;
  name: string;
  config: Record<string, unknown>;
  is_shared: boolean;
  is_own: boolean;
  owner_name?: string | null;
}

export interface SavedListViews {
  views: SavedListView[];
  default_view_id: string | null;
  can_share: boolean;
  settings_views: Record<string, unknown>;
  settings_default_view_id: string | null;
}

/** Leaving a field out keeps what the view has. Without `view_id` a new view is made. */
export interface SavedViewChange {
  view_id?: string;
  name?: string;
  config?: Record<string, unknown>;
  shared?: boolean;
}

const SEED_KEY = 'console-v2.saved-views';
type SeedStore = Record<string, { views: SavedListView[]; default_view_id: string | null }>;

function readSeed(): SeedStore {
  try {
    return objectRecord(JSON.parse(localStorage.getItem(SEED_KEY) ?? 'null')) as SeedStore;
  } catch {
    return {};
  }
}

function changeSeed<T>(change: (store: SeedStore) => T): T {
  const store = readSeed();
  const result = change(store);
  try {
    localStorage.setItem(SEED_KEY, JSON.stringify(store));
  } catch {
    // Storage may be off; the demo then forgets the view.
  }
  return result;
}

export async function listSavedViews(listKey: string): Promise<SavedListViews> {
  const live = await liveRpc<SavedListViews>('ui_saved_views_v1', { p_list_key: listKey });
  if (live) {
    const data = objectRecord(live.data);
    const text = (value: unknown) => (typeof value === 'string' && value ? value : null);
    return {
      views: (Array.isArray(data.views) ? data.views : []) as SavedListView[],
      default_view_id: text(data.default_view_id),
      can_share: data.can_share === true,
      settings_views: objectRecord(data.settings_views),
      settings_default_view_id: text(data.settings_default_view_id),
    };
  }
  await sleep(20);
  const kept = readSeed()[listKey];
  return {
    views: kept?.views ?? [],
    default_view_id: kept?.default_view_id ?? null,
    can_share: true,
    settings_views: {},
    settings_default_view_id: null,
  };
}

export async function saveListView(listKey: string, change: SavedViewChange): Promise<SavedListView> {
  const live = await liveRpc<SavedListView>('ui_save_view_v1', { p_args: { list_key: listKey, ...change } });
  if (live) return live.data as SavedListView;
  await sleep(20);
  return changeSeed((store) => {
    const list = (store[listKey] ??= { views: [], default_view_id: null });
    const name = change.name?.trim();
    if (
      name &&
      list.views.some((view) => view.id !== change.view_id && view.name.toLowerCase() === name.toLowerCase())
    ) {
      throw new Error('saved_view_name_taken');
    }
    const current = list.views.find((view) => view.id === change.view_id);
    if (change.view_id && !current) throw new Error('saved_view_not_found');
    const next: SavedListView = {
      id: current?.id ?? `view-${Date.now()}`,
      name: name ?? current?.name ?? '',
      config: change.config ?? current?.config ?? {},
      is_shared: change.shared ?? current?.is_shared ?? false,
      is_own: true,
    };
    list.views = [...list.views.filter((view) => view.id !== next.id), next];
    return next;
  });
}

export async function deleteListView(viewId: string): Promise<void> {
  if (await liveRpc('ui_delete_view_v1', { p_view_id: viewId })) return;
  await sleep(20);
  changeSeed((store) => {
    for (const list of Object.values(store)) {
      list.views = list.views.filter((view) => view.id !== viewId);
      if (list.default_view_id === viewId) list.default_view_id = null;
    }
  });
}

export async function setDefaultListView(listKey: string, viewId: string | null): Promise<void> {
  if (await liveRpc('ui_set_default_view_v1', { p_list_key: listKey, p_view_id: viewId })) return;
  await sleep(20);
  changeSeed((store) => {
    (store[listKey] ??= { views: [], default_view_id: null }).default_view_id = viewId;
  });
}
