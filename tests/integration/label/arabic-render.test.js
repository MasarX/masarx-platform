const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFileSync, writeFileSync } = require('node:fs');
const fontkit = require('@pdf-lib/fontkit');
const { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, decodePDFRawStream } = require('pdf-lib');
const { Client } = require('pg');
const { sanitize } = require('../../../scripts/ci-hosted/diagnostics.cjs');
const { assertLoopbackOnly } = require('../../../scripts/ops/ci/cloud-pool-db-local');
const { createServiceClient, removeStoragePaths } = require('../../../scripts/utils/supabase-storage');
const { assertEnv } = require('../../utils/test-env');
const { signedRendererHeaders } = require('../helpers/renderer-request');
const { createClient, createOrganization, createShipment } = require('../helpers/tenant-utils');

const fontFile = '@fontsource/noto-sans-arabic/files/noto-sans-arabic-arabic-400-normal.woff';

async function expectConnectedRtlText(bytes, fontBytes) {
  const pdf = await PDFDocument.load(bytes);
  expect(pdf.getPageCount()).toBe(1);
  const { node } = pdf.getPage(0);
  const contents = node.lookup(PDFName.of('Contents'), PDFArray);
  expect(contents.size()).toBe(1);
  const commands = Buffer.from(decodePDFRawStream(contents.lookup(0, PDFRawStream)).decode()).toString('ascii');
  const runs = [...commands.matchAll(/\/(\S+) [\d.]+ Tf\s+[\s\S]*?(?:[-\d.]+ ){4}([-\d.]+) [-\d.]+ Tm\s+<([\da-f]+)> Tj/gi)];
  expect(runs).toHaveLength(2);
  const [, arabicFontName, arabicX, glyphHex] = runs[0];
  const [, , latinX, latinHex] = runs[1];
  expect(Buffer.from(latinHex, 'hex').toString('ascii').trim()).toBe('ID');
  expect(Number(arabicX)).toBeLessThan(Number(latinX));

  const fonts = node.Resources().lookup(PDFName.of('Font'), PDFDict);
  const arabicFont = fonts.lookup(PDFName.of(arabicFontName), PDFDict);
  const cidFont = arabicFont.lookup(PDFName.of('DescendantFonts'), PDFArray).lookup(0, PDFDict);
  expect(cidFont.lookup(PDFName.of('CIDToGIDMap'), PDFName).asString()).toBe('/Identity');
  const descriptor = cidFont.lookup(PDFName.of('FontDescriptor'), PDFDict);
  const fontStream = descriptor.lookup(PDFName.of('FontFile2'), PDFRawStream);
  const embedded = fontkit.create(Buffer.from(decodePDFRawStream(fontStream).decode()));
  const fixture = fontkit.create(fontBytes);
  expect(glyphHex).toHaveLength(8);
  const glyphIds = glyphHex.match(/.{4}/g).map(hex => parseInt(hex, 16));

  // OpenType fina and init substitutions in the locked font for logical text سم, in PDF paint order.
  const expected = [77, 37].map(id => fixture.getGlyph(id).path.commands);
  expect(glyphIds.map(id => embedded.getGlyph(id).path.commands)).toEqual(expected);
}

let cleanupFixture;

afterAll(async () => {
  await cleanupFixture?.();
});

test('renders connected Arabic glyphs in right-to-left order in a shipment label PDF', async () => {
  assertEnv([
    'DATABASE_URL', 'SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY',
    'LABEL_RENDERER_SIGNING_KEY', 'LABEL_RENDERER_GATEWAY_JWT',
  ], 'Arabic label rendering');
  const { DATABASE_URL, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
  assertLoopbackOnly({ DATABASE_URL, SUPABASE_URL }, 'Arabic label rendering');
  const service = createServiceClient({ supabaseUrl: SUPABASE_URL, serviceRoleKey: SUPABASE_SERVICE_ROLE_KEY });
  const assetBucket = process.env.LABEL_ASSET_BUCKET || process.env.LABEL_RENDER_ASSETS_BUCKET || 'label-render-assets';
  const labelBucket = process.env.LABEL_RENDER_BUCKET || process.env.LABEL_RENDERER_BUCKET || 'labels';
  const fontBytes = readFileSync(require.resolve(fontFile));
  const db = new Client({ connectionString: DATABASE_URL });
  const jobId = randomUUID();
  let fontPath, pdfPath;

  // A cleanup failure is reported separately from a render or PDF assertion failure.
  cleanupFixture = async () => {
    await db.end();
    if (fontPath) {
      const storage = { supabaseUrl: SUPABASE_URL, serviceRoleKey: SUPABASE_SERVICE_ROLE_KEY };
      const options = { retry: { attempts: 1 } };
      await Promise.all([
        removeStoragePaths({ ...storage, bucket: assetBucket, paths: [fontPath] }, options),
        removeStoragePaths({ ...storage, bucket: labelBucket, paths: [pdfPath] }, options),
      ]);
    }
  };

  await db.connect();
  const { id: orgId } = await createOrganization(db, 'Arabic label fixture');
  const { id: clientId } = await createClient(db, orgId, 'Arabic label fixture client');
  const shipment = await createShipment(db, {
    organizationId: orgId,
    clientId,
    trackingNumber: `AR${jobId.replaceAll('-', '').toUpperCase()}`,
    metadata: { label_text: 'ID سم' },
  });
  const box = await db.query(`INSERT INTO public.shipment_boxes
      (shipment_id, organization_id, client_id, box_number, barcode)
    VALUES ($1, $2, $3, 1, $4) RETURNING id`, [shipment.id, orgId, clientId, `${shipment.trackingNumber}:1`]);
  fontPath = `${orgId}/arabic-label.woff`;
  pdfPath = `${orgId}/labels/${jobId}.pdf`;
  const upload = await service.storage.from(assetBucket).upload(fontPath, fontBytes, { contentType: 'font/woff' });
  if (upload.error) throw new Error(`Arabic font fixture upload failed: ${upload.error.message}`);

  await db.query(`SELECT public.upsert_settings_value_v1(
      'label_render_policy', 'client', $1,
      jsonb_set(policy.value, '{arabic}', $2::jsonb), 1, 'Arabic label rendering fixture')
    FROM public.resolve_settings_row('label_render_policy', 'global', NULL) policy`,
  [clientId, { enabled: true, direction: 'rtl', font_asset_regular: fontPath }]);

  const rendererConfig = {
    page: { width_inch: 4, height_inch: 6 },
    blocks: [{ type: 'text', x: 24, y: 24, width: 240, height: 24, font_size: 12,
      value_path: 'shipment_metadata.label_text' }],
  };
  const template = await db.query(`INSERT INTO public.label_template_specs
      (organization_id, template_key, template_scope_type, template_scope_id, renderer_config)
    VALUES ($1, 'arabic_test', 'tenant', $1, $2) RETURNING id`, [orgId, rendererConfig]);
  await db.query(`INSERT INTO public.label_jobs
      (id, organization_id, client_id, shipment_id, shipment_box_id, label_type, template_id,
       template_version, template_snapshot, idempotency_key, scheduled_at)
    VALUES ($1, $2, $3, $4, $5, 'shipping', $6, 1, $7, $1::uuid::text, 'infinity')`,
  [jobId, orgId, clientId, shipment.id, box.rows[0].id, template.rows[0].id, {
    renderer_config: rendererConfig, schema_version: 2,
  }]);

  const url = new URL('/functions/v1/label-renderer', SUPABASE_URL).href;
  const requestId = randomUUID();
  const headers = { ...await signedRendererHeaders(url), 'content-type': 'application/json',
    'x-masarx-test-request-id': requestId };
  const startedAt = new Date().toISOString();
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ organization_id: orgId, job_id: jobId }),
  });
  let httpFailure;
  if (response.status !== 200) {
    const handled = response.headers.get('x-masarx-edge-function') === 'label-renderer'
      && response.headers.get('x-masarx-renderer-transport') === '1';
    const text = await response.text().catch(() => null);
    let failure;
    try { failure = JSON.parse(text); } catch { /* The gateway can also send a plain-text error. */ }
    if (process.env.LABEL_RENDER_FAILURE_FILE) {
      const safeHeaders = new Set([
        'content-length', 'content-type', 'date', 'sb-error-code', 'server', 'via',
        'x-kong-proxy-latency', 'x-kong-response-latency', 'x-kong-upstream-latency',
        'x-masarx-edge-function', 'x-masarx-renderer-transport',
      ]);
      const result = {
        requestId, startedAt, endedAt: new Date().toISOString(), status: response.status,
        headers: Object.fromEntries([...response.headers].map(([name, value]) =>
          [name, safeHeaders.has(name) ? sanitize(value) : '[REDACTED]'])),
        body: text === null ? null : Buffer.from(sanitize(text)).subarray(0, 2048).toString('utf8'),
      };
      try { writeFileSync(process.env.LABEL_RENDER_FAILURE_FILE, JSON.stringify(result), { mode: 0o600 }); }
      catch { console.warn('Could not save label renderer HTTP diagnostics for request ' + requestId); }
    }
    const signatures = new Map([
      ['Renderer signing key is unavailable', 'renderer signing key unavailable'],
      ['name resolution failed', 'gateway DNS failure'],
      ['An invalid response was received from the upstream server', 'invalid gateway upstream response'],
      ['BOOT_ERROR', 'Edge worker boot error'],
      ['WORKER_RESOURCE_LIMIT', 'Edge worker resource limit'],
      ['WORKER_LIMIT', 'Edge worker limit'],
    ]);
    const signature = signatures.get(failure?.error ?? failure?.message)
      ?? signatures.get(failure?.code ?? response.headers.get('sb-error-code'))
      ?? 'unclassified response';
    httpFailure = 'Expected HTTP 200 from label renderer, received HTTP ' + response.status
      + ' (request ' + requestId + ', renderer handler marker ' + (handled ? 'present' : 'absent') + ', ' + signature + ')';
  }
  assert.equal(response.status, 200, httpFailure);
  const { status, job_id: resultId, file_url: fileUrl, reason } = await response.json();
  expect({ status, resultId, fileUrl, reason }).toMatchObject({ status: 'ok', resultId: jobId, fileUrl: pdfPath });

  const { data, error } = await service.storage.from(labelBucket).download(pdfPath);
  if (error) throw new Error(`Label PDF download failed: ${error.message}`);
  await expectConnectedRtlText(await data.arrayBuffer(), fontBytes);
});
