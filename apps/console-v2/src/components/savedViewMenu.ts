// The entries of a list's view menu that act on the saved view in use. Every list with saved views shows the same ones.
import type { PaletteItem } from '@/components/Palette';
import { pushToast } from '@/components/toastStore';
import { savedViewFailure, type SavedListView, type SavedViews } from '@/lib/saved-views-queries';
import { fill, type useI18n } from '@/lib/i18n';

type Translate = ReturnType<typeof useI18n>['t'];

/** Runs a change and says how it went. Gives back null when it was refused. */
export async function reportSavedView<T>(t: Translate, change: Promise<T>, done: string): Promise<T | null> {
  try {
    const result = await change;
    pushToast(done, 'good');
    return result;
  } catch (error) {
    pushToast(t(savedViewFailure(error)), 'danger');
    return null;
  }
}

export function savedViewItems(
  t: Translate,
  saved: SavedViews,
  view: SavedListView | undefined,
  onRemoved: () => void,
): PaletteItem[] {
  if (!saved.data || !view) return [];
  const { data, save, remove, setDefault } = saved;
  const named = (key: string) => fill(t(key), { name: view.name });
  const isDefault = data.default_view_id === view.id;
  const item = (key: string, label: string, onPick: () => void): PaletteItem => ({
    key,
    label,
    meta: '',
    section: t('shell.table.section.manage'),
    onPick,
  });
  return [
    ...(data.can_share && (view.is_own || view.is_shared)
      ? [
          item('__share__', t(view.is_shared ? 'savedViews.stopSharing' : 'savedViews.share'), () => {
            void reportSavedView(
              t,
              save({ view_id: view.id, shared: !view.is_shared }),
              named(view.is_shared ? 'savedViews.sharingStopped' : 'savedViews.shared'),
            ).then((result) => {
              if (result && !result.is_own && !result.is_shared) onRemoved();
            });
          }),
        ]
      : []),
    item('__default__', t(isDefault ? 'savedViews.clearDefault' : 'savedViews.makeDefault'), () => {
      void reportSavedView(
        t,
        setDefault(isDefault ? null : view.id),
        isDefault ? t('savedViews.defaultCleared') : named('savedViews.defaultSet'),
      );
    }),
    ...(view.is_own
      ? [
          item('__rename__', t('shell.table.renameView'), () => {
            const name = window.prompt(t('shell.table.newName'), view.name)?.trim();
            if (name)
              void reportSavedView(
                t,
                save({ view_id: view.id, name }),
                fill(t('savedViews.renamed'), { name }),
              );
          }),
          item('__delete__', t('shell.table.deleteView'), () => {
            if (!window.confirm(named('shell.table.deleteConfirm'))) return;
            void reportSavedView(
              t,
              remove(view.id).then(() => true),
              named('savedViews.deleted'),
            ).then((result) => result && onRemoved());
          }),
        ]
      : []),
  ];
}

/** What the menu says beside a view: shared by whom, shared by you, or the one the list opens with. */
export function savedViewNote(t: Translate, view: SavedListView, isDefault: boolean): string {
  return [
    isDefault ? t('savedViews.opensFirst') : '',
    view.is_own
      ? view.is_shared
        ? t('savedViews.sharedByYou')
        : ''
      : fill(t('savedViews.sharedBy'), { name: view.owner_name || t('savedViews.colleague') }),
  ]
    .filter(Boolean)
    .join(' · ');
}
