// release-proof-datasource-i18n.arabic.test.tsx: EN/AR localization for release-proof.tsx
// and data-source.ts (issue #302).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import * as api from '@/lib/api';
import * as dataSource from '@/lib/data-source';
import { fill } from '@/lib/i18n-catalog';
import ar from '@/lib/seed-raw/i18n/areas/ar/platform-release-proof';
import en from '@/lib/seed-raw/i18n/areas/en/platform-release-proof';
import { ReleaseProofModule } from '@/modules/platform/release-proof';
import { findUntranslated } from '@/test/helpers/untranslated';
import { renderWithProviders } from '@/test/render';

type Tree = { [key: string]: string | Tree };

function flatten(tree: Tree, prefix = ''): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, value] of Object.entries(tree)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') out.set(path, value);
    else for (const [inner, text] of flatten(value, path)) out.set(inner, text);
  }
  return out;
}

const sortedPlaceholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();

const stripPlaceholders = (text: string) => text.replace(/\{\w+\}/g, ' ');

describe('platform-release-proof i18n catalog parity', () => {
  const enEntries = flatten(en as Tree);
  const arEntries = flatten(ar as Tree);

  it('has identical keys, sorted placeholders, Arabic script, and zero Latin leakage', () => {
    expect([...arEntries.keys()].sort()).toEqual([...enEntries.keys()].sort());
    for (const [key, english] of enEntries) {
      const arabic = arEntries.get(key) ?? '';
      expect(sortedPlaceholders(arabic), key).toEqual(sortedPlaceholders(english));
      expect(arabic, key).toMatch(/[\u0600-\u06FF]/);
      expect(stripPlaceholders(arabic), key).not.toMatch(/[A-Za-z]{2,}/);
    }
  });
});

describe('data-source localized projections', () => {
  beforeEach(() => {
    dataSource.setRole('ops_admin');
  });

  afterEach(() => {
    localStorage.removeItem('console-v2.locale');
    vi.restoreAllMocks();
  });

  it('localizes operation_templates descriptions in English and Arabic', async () => {
    localStorage.setItem('console-v2.locale', 'en');
    const enRes = await dataSource.ui_list_resource_v1<{
      operation_name: string;
      kind: string;
      description: string;
    }>('operation_templates', { page_size: 200 });
    expect(enRes.rows.length).toBeGreaterThan(0);
    const enTrigger = enRes.rows.find((row) => row.kind === 'trigger');
    expect(enTrigger).toBeDefined();
    if (!enTrigger) throw new Error('expected trigger operation template');
    expect(enTrigger.description).toBe(
      fill(en.platformReleaseProof.dataSource.operationTrigger, {
        op: enTrigger.operation_name,
      }),
    );

    localStorage.setItem('console-v2.locale', 'ar');
    const arRes = await dataSource.ui_list_resource_v1<{
      operation_name: string;
      kind: string;
      description: string;
    }>('operation_templates', { page_size: 200 });
    expect(arRes.rows.length).toBe(enRes.rows.length);
    for (const row of arRes.rows) {
      expect(row.description).toContain(row.operation_name);
      const withoutOp = row.description.replace(row.operation_name, ' ');
      expect(withoutOp).toMatch(/[\u0600-\u06FF]/);
      expect(withoutOp).not.toMatch(/[A-Za-z]{2,}/);
    }
  });

  it('localizes feature_flag_summary default targeting summary in English and Arabic', async () => {
    const seedFlags = dataSource.seed.feature_flags as Array<Record<string, unknown>>;
    const syntheticId = 'ff_synthetic_i18n_no_targeting';
    seedFlags.push({
      id: syntheticId,
      key: 'synthetic_i18n_no_targeting',
      label: 'Synthetic flag',
      status: 'off',
      rollout_percentage: 0,
    });
    try {
      localStorage.setItem('console-v2.locale', 'en');
      const enRes = await dataSource.ui_list_resource_v1<{
        id: string;
        targeting: { summary: string; scopes: unknown[] };
      }>('feature_flag_summary', { page_size: 200 });
      const enRow = enRes.rows.find((row) => row.id === syntheticId);
      expect(enRow?.targeting.summary).toBe('no overrides');

      localStorage.setItem('console-v2.locale', 'ar');
      const arRes = await dataSource.ui_list_resource_v1<{
        id: string;
        targeting: { summary: string; scopes: unknown[] };
      }>('feature_flag_summary', { page_size: 200 });
      const arRow = arRes.rows.find((row) => row.id === syntheticId);
      expect(arRow?.targeting.summary).toBe(ar.platformReleaseProof.dataSource.noOverrides);
      expect(arRow?.targeting.summary).toMatch(/[\u0600-\u06FF]/);
      expect(arRow?.targeting.summary).not.toMatch(/[A-Za-z]{2,}/);
    } finally {
      const idx = seedFlags.findIndex((row) => row.id === syntheticId);
      if (idx >= 0) seedFlags.splice(idx, 1);
    }
  });
});

describe('ReleaseProofModule i18n and RTL isolation', () => {
  beforeEach(() => {
    window.history.pushState(null, '', '/platform/release-proof');
  });

  afterEach(() => {
    localStorage.removeItem('console-v2.locale');
    vi.restoreAllMocks();
  });

  it('renders English copy byte-identically and isolates technical tokens in <bdi>', async () => {
    renderWithProviders(<ReleaseProofModule />, {
      locale: 'en',
      identity: { capabilities: ['settings.read'], user: { access_scope_type: 'platform' } },
    });

    const part = (await screen.findAllByText('Backend (DB + Edge)'))[0]!;
    expect(part.tagName).toBe('BDI');
    fireEvent.click(part);
    const panel = await screen.findByTestId('release-proof-panel');
    expect(within(panel).getAllByText(/\.yml$/)[0]?.tagName).toBe('BDI');
    for (const token of [
      'api.ui_list_resource_v1',
      'release_deploy_proof_governance_v1',
      'deploy-evidence-contract.json',
      'config/ci/deploy-evidence-contract.json',
    ]) {
      expect(within(panel).getByText(token).tagName).toBe('BDI');
    }
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.getByRole('heading', { name: /Release proof/i })).toBeInTheDocument();
    expect(screen.getByText('read-only')).toBeInTheDocument();

    const kpis = screen.getByTestId('release-proof-kpis');
    expect(within(kpis).getByText('Parts')).toBeInTheDocument();
    expect(within(kpis).getByText('Configured')).toBeInTheDocument();
    expect(within(kpis).getByText('Evidence gaps')).toBeInTheDocument();
    expect(within(kpis).getByText('Console gaps')).toBeInTheDocument();
    expect(within(kpis).getByText('With documents')).toBeInTheDocument();
  });

  it('renders Arabic copy with zero untranslated chrome and <bdi> isolation', async () => {
    const originalList = api.ui_list_resource_v1;
    vi.spyOn(api, 'ui_list_resource_v1').mockImplementation((async (resource: string, opts?: unknown) => {
      if (resource === 'release_deploy_proof_governance') {
        return {
          rows: [
            {
              id: 'console-stg',
              proof_scope: 'same_sha_deploy_evidence',
              surface_id: 'console',
              surface_label: 'لوحة التحكم (المرحلة التجريبية)',
              stage: 'stg',
              deploy_environment: 'console-stg',
              stage_workflow_file: 'deploy-console.yml',
              evidence_workflow_file: 'deploy-console.yml',
              workflow_name: 'Deploy Console',
              artifact_name: 'console-stg-deploy-evidence',
              json_entry_suffix: 'console-deploy-evidence-manifest.json',
              evidence_status: 'configured',
              evidence_required: true,
              proof_guard: 'مُخرَج موحّد بنفس بصمة الالتزام',
              source_paths: ['config/ci/deploy-evidence-contract.json'],
              doc_paths: ['docs/ops/runbooks/DEPLOYMENTS.md'],
              notes: '',
            },
          ],
          total: 1,
          page: 0,
          page_size: 1000,
        };
      }
      return originalList(resource, opts as never);
    }) as typeof api.ui_list_resource_v1);

    const { container } = renderWithProviders(<ReleaseProofModule />, {
      locale: 'ar',
      identity: { capabilities: ['settings.read'], user: { access_scope_type: 'platform' } },
    });

    fireEvent.click(await screen.findByText('لوحة التحكم (المرحلة التجريبية)'));
    const panel = await screen.findByTestId('release-proof-panel');
    for (const token of [
      'deploy-console.yml',
      'console-stg',
      'console-stg-deploy-evidence',
      'console-deploy-evidence-manifest.json',
      'config/ci/deploy-evidence-contract.json',
      'docs/ops/runbooks/DEPLOYMENTS.md',
    ]) {
      expect(within(panel).getByText(token).tagName).toBe('BDI');
    }
    expect(findUntranslated(panel)).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'إغلاق' }));

    expect(
      screen.getByRole('heading', {
        name: new RegExp(
          `${ar.platformReleaseProof.page.titleAccent}\\s+${ar.platformReleaseProof.page.titlePlain}`,
        ),
      }),
    ).toBeInTheDocument();
    expect(screen.getByText(ar.platformReleaseProof.page.readOnly)).toBeInTheDocument();
    expect(screen.getByText(ar.platformReleaseProof.status.configured)).toBeInTheDocument();

    const kpis = screen.getByTestId('release-proof-kpis');
    expect(within(kpis).getByText(ar.platformReleaseProof.kpi.total)).toBeInTheDocument();
    expect(within(kpis).getByText(ar.platformReleaseProof.kpi.configured)).toBeInTheDocument();
    expect(within(kpis).getByText(ar.platformReleaseProof.kpi.gaps)).toBeInTheDocument();
    expect(within(kpis).getByText(ar.platformReleaseProof.kpi.consoleGaps)).toBeInTheDocument();
    expect(within(kpis).getByText(ar.platformReleaseProof.kpi.docsLinked)).toBeInTheDocument();

    expect(findUntranslated(container)).toEqual([]);
  });

  it('renders empty, error, and denied states in Arabic with zero untranslated text', async () => {
    const originalList = api.ui_list_resource_v1;
    vi.spyOn(api, 'ui_list_resource_v1').mockImplementation((async (resource: string, opts?: unknown) => {
      if (resource === 'release_deploy_proof_governance') {
        return { rows: [], total: 0, page: 0, page_size: 1000 };
      }
      return originalList(resource, opts as never);
    }) as typeof api.ui_list_resource_v1);

    const emptyView = renderWithProviders(<ReleaseProofModule />, {
      locale: 'ar',
      identity: { capabilities: ['settings.read'], user: { access_scope_type: 'platform' } },
    });
    expect(await screen.findByText(ar.platformReleaseProof.page.emptyText)).toBeInTheDocument();
    expect(findUntranslated(emptyView.container)).toEqual([]);
    emptyView.unmount();

    vi.restoreAllMocks();
    vi.spyOn(api, 'ui_list_resource_v1').mockImplementation((async (resource: string, opts?: unknown) => {
      if (resource === 'release_deploy_proof_governance') {
        return Promise.reject({ code: 'rpc_error' });
      }
      return originalList(resource, opts as never);
    }) as typeof api.ui_list_resource_v1);

    const errorView = renderWithProviders(<ReleaseProofModule />, {
      locale: 'ar',
      identity: { capabilities: ['settings.read'], user: { access_scope_type: 'platform' } },
    });
    expect(await screen.findByText(ar.platformReleaseProof.page.errorTitle)).toBeInTheDocument();
    const rpcBdi = screen.getByText('ui_list_resource_v1');
    expect(rpcBdi.tagName).toBe('BDI');
    expect(rpcBdi.parentElement).toHaveTextContent(
      fill(ar.platformReleaseProof.page.rpcFailed, { rpc: 'ui_list_resource_v1' }),
    );
    expect(findUntranslated(errorView.container)).toEqual([]);
    errorView.unmount();

    const deniedView = renderWithProviders(<ReleaseProofModule />, {
      locale: 'ar',
      identity: { capabilities: [], user: { access_scope_type: 'platform' } },
    });
    expect(await screen.findByText(ar.platformReleaseProof.page.deniedHint)).toBeInTheDocument();
    expect(findUntranslated(deniedView.container)).toEqual([]);
  });

  it('tells an organization that only MasarX staff can open the page, and reads nothing', async () => {
    const list = vi.spyOn(api, 'ui_list_resource_v1');
    renderWithProviders(<ReleaseProofModule />, {
      identity: { capabilities: ['settings.read'], user: { access_scope_type: 'tenant' } },
    });
    expect(await screen.findByText('Only MasarX staff can open this page.')).toBeInTheDocument();
    expect(list).not.toHaveBeenCalled();
  });
});
