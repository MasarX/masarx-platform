// platform/releases.tsx: product versions and what changed in each. Every organization reads the published notes;
// the server leaves out changes behind a feature flag that is off for the reader. Platform staff who control flags
// also write and publish the notes here.
import { useEffect, useId, useRef, useState } from 'react';
import { Button } from '@/components/Button';
import { Chip, type ChipKind } from '@/components/Chip';
import { DataTable, type DataTableAction, type DataTableColumn } from '@/components/DataTable';
import { PageHeader } from '@/components/PageHeader';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import { getLookups, lookupRow, type ReleaseChange, type ReleaseRow } from '@/lib/api';
import { CAP } from '@/lib/capabilities';
import { fill, useI18n } from '@/lib/i18n';
import { useCapability, useIdentity } from '@/lib/identity';
import { useResourceList } from '@/lib/queries';
import { useMarkReleasesSeen, useReleases, useSaveRelease, useSetReleaseStatus } from './release-queries';
import { ToolTabPanel, ToolTabs } from './tool-tabs';

const PAGE_SIZE = 20;

/** The published text in the reader's language. */
function useLocalized() {
  const { locale } = useI18n();
  return (english: string, arabic: string) => (locale === 'ar' ? arabic || english : english || arabic);
}

// ---------- Reading ----------

function WhatsNew() {
  const { t, fmtDateTime } = useI18n();
  const localized = useLocalized();
  const [limit, setLimit] = useState(PAGE_SIZE);
  const query = useReleases({ limit });
  const { mutate: markSeen } = useMarkReleasesSeen();
  // Opening the page marks everything as seen, so the first answer decides which versions show as unread.
  const [seenAt, setSeenAt] = useState<string | null | undefined>(undefined);
  const marked = useRef(false);
  const loaded = query.data;

  useEffect(() => {
    if (!loaded || marked.current) return;
    marked.current = true;
    setSeenAt(loaded.seen_at ?? null);
    markSeen();
  }, [loaded, markSeen]);

  if (query.isLoading) return <StateView kind="loading" />;
  if (query.isError) return <StateView kind="error" onRetry={() => void query.refetch()} />;
  const releases = loaded?.releases ?? [];
  if (releases.length === 0) {
    return (
      <StateView kind="empty" title={t('platformReleases.none')} hint={t('platformReleases.noneHint')} />
    );
  }

  // On a first visit only the latest version counts as unread, not the whole history.
  const isUnread = (release: ReleaseRow, index: number) =>
    seenAt === undefined
      ? false
      : seenAt === null
        ? index === 0
        : Date.parse(release.published_at ?? '') > Date.parse(seenAt);

  return (
    <div style={{ display: 'grid', gap: 12, maxWidth: 820 }} data-testid="releases-list">
      {releases.map((release, index) => {
        const summary = localized(release.summary, release.summary_ar);
        return (
          <section
            key={release.id}
            className="card"
            style={{ padding: 16 }}
            data-testid={`release-${release.id}`}
          >
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
              <h2 style={{ margin: 0, fontSize: 16 }}>
                <bdi>{localized(release.title, release.title_ar)}</bdi>
              </h2>
              {isUnread(release, index) ? (
                <Chip label={t('platformReleases.unread')} kind="info" size="xs" />
              ) : null}
            </div>
            <p className="state__hint" style={{ margin: '4px 0 0' }}>
              <bdi className="mono">{release.version}</bdi>
              {' · '}
              <bdi>
                {release.published_at ? fmtDateTime(release.published_at, { dateStyle: 'medium' }) : '—'}
              </bdi>
            </p>
            {summary ? <p style={{ margin: '8px 0 0', whiteSpace: 'pre-line' }}>{summary}</p> : null}
            <ul style={{ listStyle: 'none', margin: '12px 0 0', padding: 0, display: 'grid', gap: 10 }}>
              {release.changes.map((change, position) => {
                const body = localized(change.body, change.body_ar);
                const kind = lookupRow('release_change_kind', change.kind);
                return (
                  <li key={position} style={{ borderTop: '1px solid var(--line)', paddingTop: 10 }}>
                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                      <Chip
                        label={kind?.label ?? change.kind}
                        kind={kind?.tone as ChipKind | undefined}
                        size="xs"
                      />
                      <strong>{localized(change.title, change.title_ar)}</strong>
                      <span className="muted">
                        {lookupRow('release_area', change.area)?.label ?? change.area}
                      </span>
                    </div>
                    {body ? <p style={{ margin: '4px 0 0', whiteSpace: 'pre-line' }}>{body}</p> : null}
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
      {(loaded?.total ?? 0) > releases.length ? (
        <div>
          <Button
            label={t('platformReleases.older')}
            kind="ghost"
            disabled={query.isFetching}
            onClick={() => setLimit((current) => current + PAGE_SIZE)}
          />
        </div>
      ) : null}
    </div>
  );
}

// ---------- Writing ----------

type Draft = Pick<ReleaseRow, 'version' | 'title' | 'title_ar' | 'summary' | 'summary_ar'> & {
  changes: ReleaseChange[];
};

function emptyChange(): ReleaseChange {
  return {
    kind: getLookups('release_change_kind')[0]?.value ?? '',
    area: getLookups('release_area')[0]?.value ?? '',
    title: '',
    title_ar: '',
    body: '',
    body_ar: '',
    flag_key: null,
  };
}

/** The same rule the server applies before it publishes: both languages, or neither for optional text. */
function isComplete(draft: Draft): boolean {
  const has = (text: string) => text.trim() !== '';
  return (
    has(draft.version) &&
    has(draft.title) &&
    has(draft.title_ar) &&
    has(draft.summary) === has(draft.summary_ar) &&
    draft.changes.length > 0 &&
    draft.changes.every(
      (change) => has(change.title) && has(change.title_ar) && has(change.body) === has(change.body_ar),
    )
  );
}

function ReleaseEditor({ release, onClose }: { release: ReleaseRow | null; onClose: () => void }) {
  const id = useId();
  const { t, fmtNumber } = useI18n();
  const [draft, setDraft] = useState<Draft>(() => ({
    version: release?.version ?? '',
    title: release?.title ?? '',
    title_ar: release?.title_ar ?? '',
    summary: release?.summary ?? '',
    summary_ar: release?.summary_ar ?? '',
    changes: release?.changes ?? [emptyChange()],
  }));
  // What the server last saved, so a failed publish after a good save can simply be tried again.
  const saved = useRef(release ? { release_id: release.id, expected_updated_at: release.updated_at } : null);
  const flagsQuery = useResourceList<{ id: string; key: string; label: string }>('feature_flag_summary');
  const save = useSaveRelease();
  const setStatus = useSetReleaseStatus();
  const busy = save.isPending || setStatus.isPending;
  const isLive = release?.status === 'published';
  const complete = isComplete(draft);

  const setField = (field: keyof Omit<Draft, 'changes'>, value: string) =>
    setDraft((current) => ({ ...current, [field]: value }));
  const setChange = (index: number, patch: Partial<ReleaseChange>) =>
    setDraft((current) => ({
      ...current,
      changes: current.changes.map((change, position) =>
        position === index ? { ...change, ...patch } : change,
      ),
    }));

  const submit = async (publish: boolean) => {
    try {
      const result = await save.mutateAsync({ ...draft, ...saved.current });
      saved.current = {
        release_id: String(result.release_id),
        expected_updated_at: String(result.updated_at),
      };
      if (publish) await setStatus.mutateAsync({ release_id: saved.current.release_id, status: 'published' });
      pushToast(
        fill(t(`platformReleases.done.${publish ? 'published' : 'saved'}`), { version: draft.version }),
        'good',
      );
      onClose();
    } catch (error) {
      pushToast(error instanceof Error ? error.message : String(error), 'danger');
    }
  };

  const text = (
    field: keyof Omit<Draft, 'changes'>,
    label: string,
    options: { arabic?: boolean; long?: boolean; hint?: string } = {},
  ) => {
    const props = {
      id: `${id}-${field}`,
      value: draft[field],
      dir: options.arabic ? 'rtl' : 'ltr',
      lang: options.arabic ? 'ar' : 'en',
      'aria-describedby': options.hint ? `${id}-${field}-hint` : undefined,
      onChange: (event: { target: { value: string } }) => setField(field, event.target.value),
    };
    return (
      <div className="field">
        <label htmlFor={props.id} className="field__label">
          {label}
        </label>
        {options.long ? <textarea rows={3} {...props} /> : <input type="text" {...props} />}
        {options.hint ? (
          <span id={`${id}-${field}-hint`} className="field__hint">
            {options.hint}
          </span>
        ) : null}
      </div>
    );
  };

  const columns = {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 260px), 1fr))',
    columnGap: 12,
  };

  return (
    <form
      style={{ maxWidth: 820 }}
      data-testid="release-editor"
      onSubmit={(event) => {
        event.preventDefault();
        void submit(!isLive);
      }}
    >
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginBottom: 12 }}>
        <Button label={t('platformReleases.editor.back')} kind="ghost" disabled={busy} onClick={onClose} />
        <h2 style={{ margin: 0, fontSize: 16 }}>
          {release
            ? fill(t('platformReleases.editor.editTitle'), { version: release.version })
            : t('platformReleases.editor.newTitle')}
        </h2>
      </div>

      <div className="card" style={{ padding: 16 }}>
        {text('version', t('platformReleases.editor.version'), {
          hint: t('platformReleases.editor.versionHint'),
        })}
        <div style={columns}>
          {text('title', t('platformReleases.editor.title'))}
          {text('title_ar', t('platformReleases.editor.titleAr'), { arabic: true })}
          {text('summary', t('platformReleases.editor.summary'), { long: true })}
          {text('summary_ar', t('platformReleases.editor.summaryAr'), { arabic: true, long: true })}
        </div>
      </div>

      <h3 style={{ fontSize: 14, margin: '16px 0 8px' }}>{t('platformReleases.editor.changes')}</h3>
      <div style={{ display: 'grid', gap: 10 }}>
        {draft.changes.map((change, index) => {
          const number = fmtNumber(index + 1);
          const name = (field: string) => `${id}-change-${index}-${field}`;
          const customerVisible = lookupRow('release_area', change.area)?.metadata?.customer_visible === true;
          const changeText = (
            field: 'title' | 'title_ar' | 'body' | 'body_ar',
            label: string,
            arabic: boolean,
            long: boolean,
          ) => {
            const props = {
              id: name(field),
              value: change[field],
              dir: arabic ? 'rtl' : 'ltr',
              lang: arabic ? 'ar' : 'en',
              onChange: (event: { target: { value: string } }) =>
                setChange(index, { [field]: event.target.value }),
            };
            return (
              <div className="field">
                <label htmlFor={props.id} className="field__label">
                  {label}
                </label>
                {long ? <textarea rows={2} {...props} /> : <input type="text" {...props} />}
              </div>
            );
          };
          return (
            <fieldset
              key={index}
              className="card"
              style={{ padding: 16, margin: 0 }}
              data-testid={`release-change-${index}`}
            >
              <legend className="field__label">
                {fill(t('platformReleases.editor.change'), { number })}
              </legend>
              <div style={columns}>
                {(['kind', 'area'] as const).map((field) => (
                  <div className="field" key={field}>
                    <label htmlFor={name(field)} className="field__label">
                      {t(`platformReleases.editor.${field}`)}
                    </label>
                    <select
                      id={name(field)}
                      value={change[field]}
                      onChange={(event) => setChange(index, { [field]: event.target.value })}
                    >
                      {getLookups(field === 'kind' ? 'release_change_kind' : 'release_area').map((row) => (
                        <option key={row.value} value={row.value}>
                          {row.label}
                        </option>
                      ))}
                    </select>
                    {field === 'area' && !customerVisible ? (
                      <span className="field__hint">{t('platformReleases.editor.staffOnly')}</span>
                    ) : null}
                  </div>
                ))}
                <div className="field">
                  <label htmlFor={name('flag')} className="field__label">
                    {t('platformReleases.editor.flag')}
                  </label>
                  <select
                    id={name('flag')}
                    value={change.flag_key ?? ''}
                    aria-describedby={name('flag-hint')}
                    onChange={(event) => setChange(index, { flag_key: event.target.value || null })}
                  >
                    <option value="">{t('platformReleases.editor.noFlag')}</option>
                    {/* Keep the saved flag selectable while the list loads, or if it is not in the list. */}
                    {change.flag_key &&
                    !(flagsQuery.data?.rows ?? []).some((flag) => flag.key === change.flag_key) ? (
                      <option value={change.flag_key}>{change.flag_key}</option>
                    ) : null}
                    {(flagsQuery.data?.rows ?? []).map((flag) => (
                      <option key={flag.key} value={flag.key}>
                        {flag.label}
                      </option>
                    ))}
                  </select>
                  <span id={name('flag-hint')} className="field__hint">
                    {t('platformReleases.editor.flagHint')}
                  </span>
                </div>
              </div>
              <div style={columns}>
                {changeText('title', t('platformReleases.editor.title'), false, false)}
                {changeText('title_ar', t('platformReleases.editor.titleAr'), true, false)}
                {changeText('body', t('platformReleases.editor.body'), false, true)}
                {changeText('body_ar', t('platformReleases.editor.bodyAr'), true, true)}
              </div>
              <Button
                label={fill(t('platformReleases.editor.removeChange'), { number })}
                kind="ghost"
                size="sm"
                onClick={() =>
                  setDraft((current) => ({
                    ...current,
                    changes: current.changes.filter((_, position) => position !== index),
                  }))
                }
              />
            </fieldset>
          );
        })}
      </div>
      <div style={{ marginTop: 10 }}>
        <Button
          label={t('platformReleases.editor.addChange')}
          iconName="plus"
          kind="ghost"
          onClick={() =>
            setDraft((current) => ({ ...current, changes: [...current.changes, emptyChange()] }))
          }
        />
      </div>

      {complete ? null : <p className="state__hint">{t('platformReleases.editor.incomplete')}</p>}
      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 8, marginTop: 12 }}>
        {isLive ? (
          <Button
            label={t('platformReleases.editor.save')}
            iconName="check"
            kind="primary"
            type="submit"
            disabled={busy || !complete}
          />
        ) : (
          <>
            <Button
              label={t('platformReleases.editor.saveDraft')}
              kind="ghost"
              disabled={busy || !draft.version.trim()}
              onClick={() => void submit(false)}
            />
            <Button
              label={t('platformReleases.publish')}
              iconName="check"
              kind="primary"
              type="submit"
              disabled={busy || !complete}
            />
          </>
        )}
      </div>
    </form>
  );
}

function ManageReleases({ onEdit }: { onEdit: (release: ReleaseRow) => void }) {
  const { t, fmtNumber } = useI18n();
  const localized = useLocalized();
  const query = useReleases({ manage: true, limit: 200 });
  const setStatus = useSetReleaseStatus();

  const change = (release: ReleaseRow, status: 'published' | 'archived') =>
    setStatus.mutate(
      { release_id: release.id, status },
      {
        onSuccess: () =>
          pushToast(fill(t(`platformReleases.done.${status}`), { version: release.version }), 'good'),
        onError: (error: Error) => pushToast(error.message, 'danger'),
      },
    );

  const columns: DataTableColumn<ReleaseRow>[] = [
    {
      key: 'version',
      label: t('platformReleases.columns.version'),
      mono: true,
      sortable: true,
      filterable: true,
    },
    {
      key: 'title',
      label: t('platformReleases.columns.title'),
      sortable: true,
      filterable: true,
      render: (_raw, row) => <bdi>{localized(row.title, row.title_ar) || '—'}</bdi>,
      searchText: (row) => localized(row.title, row.title_ar),
    },
    {
      key: 'status',
      label: t('platformReleases.columns.status'),
      lookup: 'release_status',
      sortable: true,
      filterable: true,
    },
    {
      key: 'changes',
      label: t('platformReleases.columns.changes'),
      render: (_raw, row) => fmtNumber(row.changes.length),
    },
    {
      key: 'published_at',
      label: t('platformReleases.columns.published'),
      format: 'datetime',
      sortable: true,
    },
    {
      key: 'updated_at',
      label: t('platformReleases.columns.updated'),
      format: 'datetime',
      sortable: true,
      hidden: true,
    },
  ];
  const actions: DataTableAction<ReleaseRow>[] = [
    { label: t('platformReleases.edit'), icon: 'edit', kind: 'primary', onClick: onEdit },
    {
      label: t('platformReleases.publish'),
      icon: 'check',
      hidden: (row) => row.status === 'published',
      disabled: (row) => setStatus.isPending || !isComplete(row),
      disabledReason: (row) => (isComplete(row) ? undefined : t('platformReleases.editor.incomplete')),
      onClick: (row) => change(row, 'published'),
    },
    {
      label: t('platformReleases.archive'),
      icon: 'x',
      hidden: (row) => row.status === 'archived',
      disabled: () => setStatus.isPending,
      onClick: (row) => change(row, 'archived'),
    },
  ];

  if (query.isLoading) return <StateView kind="loading" />;
  if (query.isError) return <StateView kind="error" onRetry={() => void query.refetch()} />;
  return (
    <DataTable<ReleaseRow>
      columns={columns}
      rows={query.data?.releases ?? []}
      viewKey="platform_releases"
      entityKind="platform_releases"
      searchKeys={['version', 'title', 'title_ar']}
      emptyText={t('platformReleases.none')}
      allowSelection={false}
      onRowClick={onEdit}
      rowActions={actions}
    />
  );
}

// ---------- Page ----------

export function ReleasesModule() {
  const { t } = useI18n();
  const identity = useIdentity();
  // The server applies the same rule: platform staff who control feature flags.
  const canManage = useCapability(CAP.FEATURE_FLAGS_WRITE) && identity.isPlatformUser();
  const [view, setView] = useState<'whats-new' | 'manage'>('whats-new');
  const [editing, setEditing] = useState<ReleaseRow | 'new' | null>(null);
  const edit = (release: ReleaseRow | 'new') => {
    setView('manage');
    setEditing(release);
  };

  return (
    <div className="page">
      <PageHeader
        eyebrow={t('platformReleases.eyebrow')}
        titleAccent={t('platformReleases.title')}
        actions={
          canManage && !editing
            ? [
                <Button
                  key="new"
                  label={t('platformReleases.newRelease')}
                  iconName="plus"
                  kind="primary"
                  onClick={() => edit('new')}
                />,
              ]
            : undefined
        }
      />
      {canManage && editing ? (
        <ReleaseEditor release={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />
      ) : canManage ? (
        <>
          <ToolTabs
            name="releases"
            ariaLabel={t('platformReleases.title')}
            active={view}
            onChange={setView}
            tabs={[
              { id: 'whats-new', label: t('platformReleases.whatsNew') },
              { id: 'manage', label: t('platformReleases.manage') },
            ]}
          />
          <ToolTabPanel name="releases" active={view}>
            {view === 'manage' ? <ManageReleases onEdit={edit} /> : <WhatsNew />}
          </ToolTabPanel>
        </>
      ) : (
        <WhatsNew />
      )}
    </div>
  );
}
