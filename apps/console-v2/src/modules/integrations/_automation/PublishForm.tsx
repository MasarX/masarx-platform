// PublishForm.tsx: publish a listing, or a new version of one.
import { useState } from 'react';
import { Button } from '@/components/Button';
import { pushToast } from '@/components/toastStore';
import { CAP } from '@/lib/capabilities';
import {
  releaseListingVersion,
  saveListingVersion,
  type AssetKind,
  type AuthType,
  type ScopeType,
  type Visibility,
} from '@/lib/data-source/automation-marketplace';
import { useI18n } from '@/lib/i18n';
import { useCapability } from '@/lib/identity';
import { useCompleteResourceList } from '@/lib/queries';
import {
  AUTH_TYPES,
  PLACEHOLDER_NAME,
  readRequirements,
  SCOPE_TYPES,
  splitNames,
  writeManifest,
} from './manifest';
import {
  Actions,
  SelectField,
  TextField,
  useWord,
  useWrite,
  WriteError,
  type ListingRow,
  type VersionRow,
} from './shared';

const KINDS: AssetKind[] = ['workflow_template', 'integration_plugin'];
const VISIBILITIES: Visibility[] = ['private', 'tenant_shared', 'marketplace_public'];

interface NamedRow extends Record<string, unknown> {
  id: string;
  name?: string | null;
}

interface PluginVersionRow extends Record<string, unknown> {
  id: string;
  plugin_id: string;
  version?: string | null;
  version_label?: string | null;
}

/** The workflows or plugin versions the operator can publish, by name. */
function useSources(kind: AssetKind) {
  const workflows = kind === 'workflow_template';
  const canReadWorkflows = useCapability(CAP.WORKFLOWS_READ);
  const canReadPlugins = useCapability(CAP.INTEGRATION_PLUGINS_READ);
  const templates = useCompleteResourceList<NamedRow>('workflow_templates', undefined, {
    enabled: workflows && canReadWorkflows,
  });
  const plugins = useCompleteResourceList<NamedRow>('integration_plugins', undefined, {
    enabled: !workflows && canReadPlugins,
  });
  const versions = useCompleteResourceList<PluginVersionRow>('integration_plugin_versions', undefined, {
    enabled: !workflows && canReadPlugins,
  });
  const pluginNames = new Map((plugins.data?.rows ?? []).map((row) => [row.id, row.name]));
  return {
    failed: workflows ? templates.isError : plugins.isError || versions.isError,
    options: workflows
      ? (templates.data?.rows ?? [])
          .filter((row) => row.name)
          .map((row) => ({ value: row.id, label: row.name! }))
      : (versions.data?.rows ?? [])
          .filter((row) => pluginNames.get(row.plugin_id))
          .map((row) => ({
            value: row.id,
            label: `${pluginNames.get(row.plugin_id)} ${row.version_label ?? row.version ?? ''}`.trim(),
          })),
  };
}

export function PublishForm({
  listing,
  latest,
  onDone,
  onCancel,
}: {
  listing?: ListingRow;
  /** The version a new one starts from. */
  latest?: VersionRow;
  onDone: (listingId: string) => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const word = useWord();
  const base = readRequirements(latest?.manifest);
  const [kind, setKind] = useState<AssetKind>(listing?.asset_kind ?? 'workflow_template');
  const [sourceId, setSourceId] = useState('');
  const [title, setTitle] = useState(listing?.title ?? '');
  const [summary, setSummary] = useState(listing?.summary ?? '');
  const [guide, setGuide] = useState(String(latest?.docs?.summary ?? ''));
  const [visibility, setVisibility] = useState<Visibility>(listing?.visibility ?? 'private');
  const [values, setValues] = useState(base.values.map(({ key }) => key).join(', '));
  const [connections, setConnections] = useState(base.connections);
  const [scopeTypes, setScopeTypes] = useState<ScopeType[]>(base.scopeTypes);
  const [notes, setNotes] = useState('');
  const sources = useSources(kind);
  const names = splitNames(values);
  const namesValid = [...names, ...connections.map(({ key }) => key)].every((name) =>
    PLACEHOLDER_NAME.test(name),
  );
  const ready = Boolean(sourceId && title.trim() && scopeTypes.length && namesValid);

  const input = () => ({
    listingId: listing?.id,
    kind,
    sourceId,
    title: title.trim(),
    summary: summary.trim(),
    visibility,
    manifest: writeManifest(latest?.manifest, {
      title: title.trim(),
      summary: summary.trim(),
      values: names,
      connections,
      scopeTypes,
    }),
    docs: { ...latest?.docs, summary: guide.trim() },
  });
  const draft = useWrite(() => saveListingVersion(input()), t('automationMarketplace.publish.draftSaved'));
  const publish = useWrite(async () => {
    const saved = await saveListingVersion(input());
    // The draft stays when publishing is refused, so the next try publishes it instead of saving another.
    const refusal = await releaseListingVersion({
      versionId: saved.versionId,
      visibility,
      notes: notes.trim(),
    }).then(
      () => null,
      (error: unknown) => error,
    );
    return { ...saved, refusal };
  });
  const [kept, setKept] = useState<{ listingId: string; versionId: string; refusal: unknown } | null>(null);
  const pending = draft.pending || publish.pending;

  if (kept) {
    return (
      <>
        <p role="status">{t('automationMarketplace.publish.draftKept')}</p>
        <ReleaseForm
          version={{ id: kept.versionId, visibility }}
          refusal={kept.refusal}
          onDone={() => onDone(kept.listingId)}
          onCancel={() => onDone(kept.listingId)}
        />
      </>
    );
  }
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (!ready || pending) return;
        publish.run(undefined, (result) => {
          if (result.refusal) {
            setKept(result);
            return;
          }
          pushToast(
            t(
              visibility === 'marketplace_public'
                ? 'automationMarketplace.publish.sent'
                : 'automationMarketplace.publish.done',
            ),
            'good',
          );
          onDone(result.listingId);
        });
      }}
    >
      {listing ? null : (
        <SelectField
          label={t('automationMarketplace.publish.kind')}
          value={kind}
          onChange={(value) => {
            setKind(value as AssetKind);
            setSourceId('');
          }}
          options={KINDS.map((value) => ({ value, label: word('kind', value) }))}
        />
      )}
      <SelectField
        label={word('kind', kind)}
        value={sourceId}
        onChange={setSourceId}
        options={sources.options}
        placeholder={t('automationMarketplace.form.choose')}
        hint={
          sources.failed
            ? t('automationMarketplace.publish.sourcesFailed')
            : listing
              ? t('automationMarketplace.publish.sameSource')
              : undefined
        }
      />
      {listing ? null : (
        <>
          <TextField
            label={t('automationMarketplace.publish.title')}
            value={title}
            onChange={setTitle}
            required
          />
          <TextField
            label={t('automationMarketplace.publish.summary')}
            value={summary}
            onChange={setSummary}
          />
        </>
      )}
      <TextField
        label={t('automationMarketplace.publish.guide')}
        value={guide}
        onChange={setGuide}
        rows={3}
      />
      <SelectField
        label={t('automationMarketplace.publish.audience')}
        value={visibility}
        onChange={(value) => setVisibility(value as Visibility)}
        options={VISIBILITIES.map((value) => ({ value, label: word('visibility', value) }))}
        hint={visibility === 'marketplace_public' ? t('automationMarketplace.publish.reviewed') : undefined}
      />
      {visibility === 'marketplace_public' ? (
        <TextField
          label={t('automationMarketplace.publish.notes')}
          value={notes}
          onChange={setNotes}
          rows={2}
        />
      ) : null}
      <TextField
        label={t('automationMarketplace.publish.values')}
        value={values}
        onChange={setValues}
        technical
        hint={
          namesValid
            ? t('automationMarketplace.publish.valuesHint')
            : t('automationMarketplace.publish.namesInvalid')
        }
      />
      <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
        <legend className="field__label">{t('automationMarketplace.publish.connections')}</legend>
        {connections.map((connection, index) => {
          const change = (patch: Partial<typeof connection>) =>
            setConnections(connections.map((row, at) => (at === index ? { ...row, ...patch } : row)));
          return (
            <div
              key={index}
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))',
                gap: 8,
                alignItems: 'end',
              }}
            >
              <TextField
                label={t('automationMarketplace.publish.connectionName')}
                value={connection.key}
                onChange={(key) => change({ key: key.trim() })}
                technical
                required
              />
              <SelectField
                label={t('automationMarketplace.connection.auth')}
                placeholder={t('automationMarketplace.publish.anyAuth')}
                value={
                  connection.authTypes.length === 1
                    ? connection.authTypes[0]!
                    : connection.authTypes.length
                      ? 'several'
                      : ''
                }
                onChange={(value) => change({ authTypes: value ? [value as AuthType] : [] })}
                options={[
                  ...(connection.authTypes.length > 1
                    ? [{ value: 'several', label: t('automationMarketplace.publish.severalAuth') }]
                    : []),
                  ...AUTH_TYPES.map((value) => ({ value, label: word('auth', value) })),
                ]}
              />
              <div className="field">
                <Button
                  label={t('automationMarketplace.publish.removeConnection')}
                  size="sm"
                  kind="ghost"
                  onClick={() => setConnections(connections.filter((_, at) => at !== index))}
                />
              </div>
            </div>
          );
        })}
        <Button
          label={t('automationMarketplace.publish.addConnection')}
          iconName="plus"
          size="sm"
          kind="ghost"
          onClick={() => setConnections([...connections, { key: '', authTypes: [] }])}
        />
      </fieldset>
      <fieldset style={{ border: 0, padding: 0, marginBlock: 12, marginInline: 0 }}>
        <legend className="field__label">{t('automationMarketplace.publish.scopes')}</legend>
        {SCOPE_TYPES.map((type) => (
          <label
            key={type}
            style={{ display: 'inline-flex', gap: 6, alignItems: 'center', marginInlineEnd: 14 }}
          >
            <input
              type="checkbox"
              checked={scopeTypes.includes(type)}
              onChange={(event) =>
                setScopeTypes(
                  SCOPE_TYPES.filter((option) =>
                    option === type ? event.target.checked : scopeTypes.includes(option),
                  ),
                )
              }
            />
            {word('scope', type)}
          </label>
        ))}
      </fieldset>
      <WriteError error={publish.error ?? draft.error} />
      <Actions>
        <Button
          type="submit"
          kind="primary"
          capability={CAP.AUTOMATION_MARKETPLACE_PUBLISH}
          disabled={!ready || pending}
          label={t(
            visibility === 'marketplace_public'
              ? 'automationMarketplace.publish.send'
              : 'automationMarketplace.publish.submit',
          )}
        />
        <Button
          label={t('automationMarketplace.publish.saveDraft')}
          capability={CAP.AUTOMATION_MARKETPLACE_PUBLISH}
          disabled={!ready || pending}
          onClick={() => draft.run(undefined, ({ listingId }) => onDone(listingId))}
        />
        <Button
          label={t('automationMarketplace.form.cancel')}
          kind="ghost"
          disabled={pending}
          onClick={onCancel}
        />
      </Actions>
    </form>
  );
}

/** Publish a version that is still a draft, or send a rejected one again. */
export function ReleaseForm({
  version,
  refusal,
  onDone,
  onCancel,
}: {
  version: Pick<VersionRow, 'id' | 'visibility'>;
  refusal?: unknown;
  onDone: () => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const word = useWord();
  const [visibility, setVisibility] = useState<Visibility>(version.visibility);
  const [notes, setNotes] = useState('');
  const isPublic = visibility === 'marketplace_public';
  const release = useWrite(
    releaseListingVersion,
    t(isPublic ? 'automationMarketplace.publish.sent' : 'automationMarketplace.publish.done'),
  );
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (!release.pending) release.run({ versionId: version.id, visibility, notes: notes.trim() }, onDone);
      }}
    >
      <SelectField
        label={t('automationMarketplace.publish.audience')}
        value={visibility}
        onChange={(value) => setVisibility(value as Visibility)}
        options={VISIBILITIES.map((value) => ({ value, label: word('visibility', value) }))}
        hint={isPublic ? t('automationMarketplace.publish.reviewed') : undefined}
      />
      {isPublic ? (
        <TextField
          label={t('automationMarketplace.publish.notes')}
          value={notes}
          onChange={setNotes}
          rows={2}
        />
      ) : null}
      <WriteError error={release.error ?? refusal} />
      <Actions>
        <Button
          type="submit"
          kind="primary"
          capability={CAP.AUTOMATION_MARKETPLACE_PUBLISH}
          disabled={release.pending}
          label={t(isPublic ? 'automationMarketplace.publish.send' : 'automationMarketplace.publish.submit')}
        />
        <Button
          label={t('automationMarketplace.form.cancel')}
          kind="ghost"
          disabled={release.pending}
          onClick={onCancel}
        />
      </Actions>
    </form>
  );
}
