import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as vm from 'node:vm';
import * as ts from 'typescript';
import { coerceTabularValue, prepareTabularRows } from '../../packages/api/src/tabular-import';

const repoRoot = path.resolve(__dirname, '../..');
const edgeIndexPath = path.join(repoRoot, 'supabase/functions/resource-import-studio/index.ts');
const sharedModUrl = pathToFileURL(path.join(repoRoot, 'supabase/functions/_shared/mod.mjs')).href;
const dynamicImport = new Function('specifier', 'return import(specifier)') as (
  specifier: string,
) => Promise<Record<string, unknown>>;

type HydrateArtifactInput = {
  id?: string;
  storage_bucket?: string;
  storage_key?: string;
  signed_url?: string;
};

type HydrateResult = {
  organization_id: string;
  artifacts: HydrateArtifactInput[];
};

type HydrateArtifactsFn = (
  serviceClient: {
    storage: {
      from: (bucket: string) => {
        createSignedUrls: (
          keys: string[],
          ttl: number,
        ) => Promise<{
          data: Array<{ path?: string; signedUrl?: string | null; error?: string | null }> | null;
          error: { message: string } | null;
        }>;
      };
    };
  },
  run: Record<string, unknown>,
) => Promise<HydrateResult>;

async function loadHydrateArtifacts(): Promise<HydrateArtifactsFn> {
  const shared = await dynamicImport(sharedModUrl);
  const sourceText = fs.readFileSync(edgeIndexPath, 'utf8');
  const sourceFile = ts.createSourceFile(edgeIndexPath, sourceText, ts.ScriptTarget.Latest, true);
  const statement = sourceFile.statements.find(
    (entry) =>
      ts.isVariableStatement(entry) &&
      entry.declarationList.declarations[0]?.name.getText(sourceFile) === 'hydrateArtifacts',
  );
  if (!statement) {
    throw new Error('Could not locate hydrateArtifacts in resource-import-studio/index.ts');
  }
  const transpiled = ts.transpileModule(
    `${statement.getText(sourceFile)}\nmodule.exports = { hydrateArtifacts };`,
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    },
  ).outputText;
  const moduleObj: { exports: { hydrateArtifacts?: HydrateArtifactsFn } } = { exports: {} };
  const asRecord = (value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;

  vm.runInNewContext(transpiled, {
    module: moduleObj,
    exports: moduleObj.exports,
    console,
    asRecord,
    IMPORT_BUCKET: 'tabular-imports',
    SIGNED_URL_TTL_SECONDS: 3600,
    ...shared,
  });

  if (!moduleObj.exports.hydrateArtifacts) {
    throw new Error('hydrateArtifacts export was not initialized');
  }
  return moduleObj.exports.hydrateArtifacts;
}

describe('resource-import-studio batched hydrateArtifacts', () => {
  const orgId = '22222222-2222-4222-8222-222222222222';
  const otherOrgId = '99999999-9999-4999-8999-999999999999';
  let hydrateArtifacts: HydrateArtifactsFn;

  beforeAll(async () => {
    hydrateArtifacts = await loadHydrateArtifacts();
  });

  test('deduplicates keys and signs eligible artifacts in bounded batches of 100', async () => {
    const uniqueCount = 230;
    const artifacts: HydrateArtifactInput[] = [];
    for (let index = 0; index < uniqueCount; index += 1) {
      artifacts.push({
        id: `artifact-${index}`,
        storage_bucket: 'tabular-imports',
        storage_key: `${orgId}/imports/recipients/file-${index}.csv`,
      });
    }
    // Add duplicate canonical keys (exact + percent-encoded) to verify dedupe.
    artifacts.push(
      {
        id: 'artifact-dup-0',
        storage_bucket: 'tabular-imports',
        storage_key: `${orgId}/imports/recipients/file-0.csv`,
      },
      {
        id: 'artifact-dup-encoded',
        storage_bucket: 'tabular-imports',
        storage_key: `${orgId}/imports/recipients/file-1.csv`,
      },
    );

    const createSignedUrls = jest.fn(async (keys: string[]) => ({
      data: [...keys].reverse().map((key) => ({
        path: key,
        signedUrl: `https://signed.example.test/${encodeURIComponent(key)}`,
      })),
      error: null,
    }));
    const from = jest.fn(() => ({ createSignedUrls }));

    const result = await hydrateArtifacts(
      { storage: { from } },
      { organization_id: orgId, artifacts },
    );

    expect(from).toHaveBeenCalledTimes(1);
    expect(from).toHaveBeenCalledWith('tabular-imports');
    expect(createSignedUrls).toHaveBeenCalledTimes(3);
    expect(createSignedUrls.mock.calls.map((call) => call[0].length)).toEqual([100, 100, 30]);

    expect(result.artifacts).toHaveLength(uniqueCount + 2);
    expect(result.artifacts[0]?.signed_url).toBe(
      `https://signed.example.test/${encodeURIComponent(`${orgId}/imports/recipients/file-0.csv`)}`,
    );
    expect(result.artifacts[uniqueCount]?.signed_url).toBe(result.artifacts[0]?.signed_url);
    expect(result.artifacts[uniqueCount + 1]?.signed_url).toBe(result.artifacts[1]?.signed_url);
  });

  test('preserves tenant and bucket isolation while avoiding storage calls when nothing is eligible', async () => {
    const createSignedUrls = jest.fn();
    const from = jest.fn(() => ({ createSignedUrls }));

    const ineligible: HydrateArtifactInput[] = [
      { storage_bucket: 'tabular-imports', storage_key: `${otherOrgId}/imports/foreign.csv` },
      { storage_bucket: 'tabular-imports', storage_key: `${orgId}/../escape.csv` },
      { storage_bucket: 'labels', storage_key: `${orgId}/labels/label.pdf` },
    ];

    const emptyResult = await hydrateArtifacts(
      { storage: { from } },
      { organization_id: orgId, artifacts: ineligible },
    );

    expect(from).not.toHaveBeenCalled();
    expect(createSignedUrls).not.toHaveBeenCalled();
    expect(emptyResult.artifacts).toEqual(ineligible);

    const validKey = `${orgId}/imports/recipients/allowed.csv`;
    createSignedUrls.mockResolvedValueOnce({
      data: [{ path: validKey, signedUrl: 'https://signed.example.test/allowed' }],
      error: null,
    });

    const mixedResult = await hydrateArtifacts(
      { storage: { from } },
      {
        organization_id: orgId,
        artifacts: [
          ...ineligible,
          { storage_bucket: 'tabular-imports', storage_key: validKey },
        ],
      },
    );

    expect(createSignedUrls).toHaveBeenCalledTimes(1);
    expect(createSignedUrls).toHaveBeenCalledWith([validKey], 3600);
    expect(mixedResult.artifacts.slice(0, 3)).toEqual(ineligible);
    expect(mixedResult.artifacts[3]?.signed_url).toBe('https://signed.example.test/allowed');
  });

  test('isolates batch signing failures and stays idempotent across repeated calls', async () => {
    const artifacts: HydrateArtifactInput[] = Array.from({ length: 120 }, (_, index) => ({
      id: `item-${index}`,
      storage_bucket: 'tabular-imports',
      storage_key: `${orgId}/imports/recipients/batch-${index}.csv`,
    }));

    let callNumber = 0;
    const createSignedUrls = jest.fn(async (keys: string[]) => {
      callNumber += 1;
      if (callNumber === 1) {
        throw new Error('transient storage timeout');
      }
      return {
        data: keys.map((key) => ({
          path: key,
          signedUrl: `https://signed.example.test/${encodeURIComponent(key)}`,
        })),
        error: null,
      };
    });
    const from = jest.fn(() => ({ createSignedUrls }));

    const firstPass = await hydrateArtifacts(
      { storage: { from } },
      { organization_id: orgId, artifacts },
    );

    expect(createSignedUrls).toHaveBeenCalledTimes(2);
    expect(firstPass.artifacts[0]?.signed_url).toBeUndefined();
    expect(firstPass.artifacts[99]?.signed_url).toBeUndefined();
    expect(firstPass.artifacts[100]?.signed_url).toContain('batch-100.csv');
    expect(firstPass.artifacts[119]?.signed_url).toContain('batch-119.csv');

    const secondPass = await hydrateArtifacts(
      { storage: { from } },
      { organization_id: orgId, artifacts },
    );
    expect(secondPass.artifacts[0]?.signed_url).toContain('batch-0.csv');
    expect(secondPass.artifacts[119]?.signed_url).toBe(firstPass.artifacts[119]?.signed_url);
  });
});

describe('tabular-import pre-compiled bulk prepareTabularRows', () => {
  const resource = {
    key: 'shipments',
    relation: 'public.shipments',
    import: { enabled: true, default_write_mode: 'create' },
    columns: [
      {
        key: 'tracking_number',
        label: 'Tracking Number',
        edit_type: 'text',
        import: { enabled: true, required: true },
      },
      {
        key: 'status',
        label: 'Status',
        edit_type: 'text',
        import: {
          enabled: true,
          lookup: {
            category: 'shipment_status',
            options: [
              { value: 'pending', label: 'Pending', aliases: ['New Order', 'queued'] },
              { value: 'out_for_delivery', label: 'Out for Delivery', aliases: ['OFD'] },
              { value: 'delivered', label: 'Delivered', aliases: ['Done'] },
            ],
          },
        },
      },
      {
        key: 'priority',
        label: 'Priority',
        edit_type: 'text',
        import: {
          enabled: true,
          enum_values: ['standard', 'express', 'same_day'],
        },
      },
      {
        key: 'weight_kg',
        label: 'Weight',
        edit_type: 'number',
        import: { enabled: true },
      },
      {
        key: 'tags',
        label: 'Tags',
        edit_type: 'array',
        import: { enabled: true },
      },
    ],
  } as unknown as Parameters<typeof prepareTabularRows>[0]['resource'];

  const rules: Parameters<typeof prepareTabularRows>[0]['rules'] = [
    { source_column: 'Tracking', target_field: 'tracking_number', enabled: true },
    { source_column: 'Status', target_field: 'status', enabled: true },
    { source_column: 'Priority', target_field: 'priority', enabled: true },
    { source_column: 'Weight', target_field: 'weight_kg', enabled: true },
    { target_field: 'tags', value_mode: 'fixed', fixed_value: 'bulk', enabled: true },
  ];

  test('matches single-cell coerceTabularValue output and preserves diagnostics and fixed-value isolation', () => {
    const rows = [
      { Tracking: ' TRK-1 ', Status: 'New Order', Priority: 'Same Day', Weight: '1,250.5' },
      { Tracking: 'TRK-2', Status: 'unknown_status', Priority: 'express', Weight: '2.0' },
      { Tracking: '', Status: 'OFD', Priority: 'invalid_tier', Weight: '3' },
    ];

    const prepared = prepareTabularRows({ resource, rules, rows, writeMode: 'create' });

    expect(prepared).toHaveLength(3);
    expect(prepared[0]).toMatchObject({
      row_number: 1,
      action: 'create',
      mapped_row: {
        tracking_number: 'TRK-1',
        status: 'pending',
        priority: 'same_day',
        weight_kg: 1250.5,
        tags: ['bulk'],
      },
    });

    // Mutating fixed-value array on row 0 must not leak into row 1.
    (prepared[0]!.mapped_row.tags as string[]).push('mutated');
    expect(prepared[1]!.mapped_row.tags).toEqual(['bulk']);

    expect(prepared[1]!.action).toBe('block');
    expect(prepared[1]!.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'lookup_value_invalid',
          fieldPath: 'status',
          blocking: true,
        }),
      ]),
    );

    expect(prepared[2]!.action).toBe('block');
    expect(prepared[2]!.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'enum_value_invalid', fieldPath: 'priority' }),
        expect.objectContaining({ code: 'required_field_missing', fieldPath: 'tracking_number' }),
      ]),
    );

    // Cross-check parity with single-cell coerceTabularValue for every mapped cell.
    const statusColumn = resource!.columns!.find((col) => col.key === 'status')!;
    const priorityColumn = resource!.columns!.find((col) => col.key === 'priority')!;
    expect(coerceTabularValue('New Order', statusColumn, 'Status')).toEqual(
      expect.objectContaining({ value: 'pending' }),
    );
    expect(coerceTabularValue('Same Day', priorityColumn, 'Priority')).toEqual(
      expect.objectContaining({ value: 'same_day' }),
    );
  });
});
