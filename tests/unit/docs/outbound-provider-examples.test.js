const { readFileSync, statSync } = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../../..');
const guidePath = 'docs/tests/workflows/outbound-api.md';
const read = (file) => readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');
const migration = (file) => read(`supabase/migrations/${file}.sql`);
const guide = read(guidePath);
const sections = guide.split('\n## Rendered provider examples\n')[1].split(/^#### /m);

const examples = sections.slice(1).map((section) => {
  const operation = section.split('\n')[0].match(/\(`([a-z0-9_]+)`\)$/)[1];
  return { operation, section };
});

const outboundHandler = migration('202512271715_workflow_handler_defaults');
const callTypes = outboundHandler.match(/v_call_type NOT IN \(([^\n]+)\)/)[1].match(/[a-z_]+/g);
const templateSources = [
  migration('202510150223_seed_workflow_templates'),
  migration('202511281000_geocoding_provider_templates_resync'),
  migration('202512011422_geocoding_reverse_template_apply'),
  migration('202601030100_geocoding_ai_extract_openai'),
  migration('202512141601_alert_delivery_ssot_refactor'),
];
const templateMethods = Object.fromEntries(templateSources.flatMap((source) =>
  Array.from(source.matchAll(/^\s*'((?:logestechs|dialog360|geocoding|geo_ai|ops_oncall)_\w+_v1)',\s*(?:'outbound_http',\s*'v1',\s*'comms_whatsapp',\s*)?'([A-Z]+)'/gm),
    ([, operation, method]) => [operation, method])));

const carrierRoutes = migration('202602250620_logestechs_v2_canonical_route_reconcile_v1');
const updateRoute = migration('202604071330_uc178_provider_update_contract_v1');
const routePattern = /'(logestechs_v2_\w+)',\s*TRUE,\s*'[A-Z]+',\s*'[^']+',\s*'global',\s*NULL,\s*v_provider_id,\s*'([A-Z]+)',\s*'([^']+)'/g;
const routes = Object.fromEntries([carrierRoutes, updateRoute].flatMap((source) =>
  Array.from(source.matchAll(routePattern), ([, operation, method, pathname]) => [operation, { method, pathname }])));

const rendererSource = read('supabase/functions/label-renderer/auth.mjs');
const rendererOperations = JSON.parse(rendererSource.match(/if \(!([^\n]+)\.includes\(operation\)\)/)[1])
  .map((name) => `label_renderer_${name}`);

const whatsAppPath = require('../../../config/ci/provider-certification.json').dialog360.path;
const requestPaths = {
  client_webhook: '/webhooks/logestechs',
  comms_whatsapp: whatsAppPath,
  dialog360_send_whatsapp_status_v1: whatsAppPath,
  ops_oncall_whatsapp_alert_v1: whatsAppPath,
  logestechs_create_shipment_v1: '/api/v2/shipments',
  geocoding_here_forward_v1: '/v1/geocode',
  geocoding_here_reverse_v1: '/v1/revgeocode',
  geocoding_google_forward_v1: '/maps/api/geocode/json',
  geo_ai_extract_address_v1: '/v1/chat/completions',
};

const queryFields = {
  geocoding_here_forward_v1: 'q lang limit apiKey',
  geocoding_here_reverse_v1: 'at lang limit apiKey',
  geocoding_google_forward_v1: 'address language key',
};

function checkSynthetic(value, key = '') {
  const credentialPlaceholder = /^(?:(?:Bearer|Basic) )?<[-a-z]+>$/;
  if (/authorization|token|password|secret|api[-_]?key|^key$/i.test(key)) {
    expect(value).toEqual(expect.stringMatching(credentialPlaceholder));
  }
  if (/phone/i.test(key) || key === 'to') {
    expect(value).toEqual(expect.stringMatching(/^\+?120255501\d{2}$/));
  }
  if (value && typeof value === 'object') {
    for (const [name, entry] of Object.entries(value)) checkSynthetic(entry, name);
    return;
  }
  if (typeof value !== 'string') return;

  for (const [url] of value.matchAll(/https?:\/\/[^\s"'<>]+/gi)) {
    const parsed = new URL(url);
    expect(parsed.hostname).toMatch(/(?:^|\.)example\.invalid$/);
    expect(parsed.username + parsed.password).toBe('');
    for (const [param, entry] of parsed.searchParams) checkSynthetic(entry, param);
  }
  for (const [email] of value.matchAll(/[^\s"'<>]+@[^\s"'<>]+/g)) {
    expect(email).toMatch(/^[\w.+-]+@example\.invalid$/);
  }
  if (/^(?:receiverName|senderName|formatted_address|city|district|street|state|county|addressLine1)$/i.test(key)) {
    expect(value).toMatch(/^(?:\d+ )?Test /);
  }
  if (/^(?:id|uuid|.*[_-]id|barcode|trackingNumber|shipmentId|orderId|invoiceNumber|supplierInvoice)$/i.test(key)) {
    expect(value).toMatch(/^(?:TEST-[\w-]+|999999|00000000-0000-4000-8000-0000000000[0-9a-f]{2})$/);
  }
}

const requestFields = {
  provider_api: 'headers.content-type',
  client_webhook: 'headers.authorization headers.content-type body.packageId body.newStatus body.barcode body.time',
  comms_sms: 'body.message_text body.recipient.id body.recipient.phone_number',
  comms_email: 'body.message_text body.recipient.id body.recipient.email',
  comms_voice: 'body.message_text body.recipient.id body.recipient.phone_number',
  comms_whatsapp: 'headers.D360-API-KEY body.to body.recipient_type body.type body.messaging_product body.text.body',
  dialog360_send_whatsapp_status_v1: 'headers.D360-API-KEY body.to body.type body.messaging_product body.template.name body.template.language.code body.template.components',
  ops_oncall_whatsapp_alert_v1: 'headers.D360-API-KEY body.to body.type body.messaging_product body.text.body',
  logestechs_v2_create_shipment_by_email: 'body.email body.password body.pkgUnitType body.pkg.receiverName body.pkg.receiverPhone body.pkg.senderName body.pkg.senderPhone body.pkg.quantity body.pkg.shipmentType body.pkg.serviceType body.pkg.integrationSource body.destinationAddress.addressLine1',
  logestechs_create_shipment_v1: 'headers.authorization headers.x-trace-id body.companyId body.shipmentType body.serviceType body.senderName body.senderPhone body.receiverName body.receiverPhone body.destinationVillage',
  logestechs_v2_update_package: 'body.email body.password body.destinationAddress.addressLine1',
  logestechs_v2_cancel_package: 'body.email body.password',
  logestechs_v2_print_packages_pdf: 'body.ids[0]',
  logestechs_v2_login_by_email: 'body.email body.password body.companyId body.device.operatingSystem body.device.UUID',
  geo_ai_extract_address_v1: 'headers.authorization body.model body.temperature body.response_format.type body.messages[0].content body.messages[1].content',
  label_renderer_print: 'body.organization_id body.print.organization_id body.print.shipments[0].shipment_id',
  label_renderer_bundle: 'body.bundle.organization_id body.bundle.label_ids[0]',
  label_renderer_jobs: 'body.organization_id body.job_ids[0] body.max_jobs',
};

const responseFields = {
  client_webhook: 'body',
  comms_whatsapp: 'body.messages[0].id',
  dialog360_send_whatsapp_status_v1: 'body.messages[0].id',
  ops_oncall_whatsapp_alert_v1: 'body.messages[0].id',
  logestechs_v2_print_packages_pdf: 'headers.content-type',
  label_renderer_print: 'body.status body.artifact_kind body.bundle.file_path body.bundle.file_url body.bundle.signed_url',
  label_renderer_bundle: 'body.status body.file_path body.file_url body.signed_url',
  label_renderer_jobs: 'body.status body.job_id body.file_url',
};

function mappingPaths(source, mappingKey, end) {
  const mapping = source.split(mappingKey)[1].split(end)[0];
  return [...new Set(Array.from(mapping.matchAll(/["']\$\.([\w.\[\]]+)["']/g), ([, field]) => field))];
}

const [legacyTemplates, geocodingTemplates, , addressExtraction] = templateSources;
const responseMappings = {
  logestechs_create_shipment_v1: mappingPaths(legacyTemplates, "'logestechs::create_shipment::v1',", '$$::jsonb'),
  geocoding_here_forward_v1: [
    ...mappingPaths(geocodingTemplates, "'geocoding::here_forward::v1',", 'ON CONFLICT'),
    ...mappingPaths(migration('202512251630_geocoding_here_forward_mapping_short_code_fields'), "'field_mappings',", 'WHERE mapping_type'),
  ],
  geocoding_here_reverse_v1: mappingPaths(migration('202601051730_here_reverse_mapping_fix'), 'SET mapping_config', 'WHERE mapping_key'),
  geocoding_google_forward_v1: mappingPaths(geocodingTemplates, "'geocoding::google_forward::v1',", 'ON CONFLICT'),
  geo_ai_extract_address_v1: mappingPaths(addressExtraction, "'response_content_path',", "'auth',"),
};

function expectFields(object, fields = '') {
  for (const field of fields.split(' ').filter(Boolean)) expect(object).toHaveProperty(field);
}

function readExample(section) {
  const blocks = [...section.matchAll(/^```json\n([\s\S]*?)^```$/gm)];
  expect(blocks).toHaveLength(1);
  expect(section.match(/^```/gm)).toHaveLength(2);
  return JSON.parse(blocks[0][1]);
}

test('documents every built-in outbound operation once', () => {
  const supported = [...callTypes, ...Object.keys(templateMethods), ...Object.keys(routes), ...rendererOperations];
  expect(examples.map(({ operation }) => operation).sort()).toEqual(supported.sort());
  expect(guide.match(/^```json$/gm)).toHaveLength(examples.length);
});

test('links every example to existing repository source lines', () => {
  for (const section of sections) {
    const links = [...section.matchAll(/\]\(([^)]+)\)/g)].map(([, href]) => href);
    expect(links.length).toBeGreaterThan(0);
    for (const href of links) {
      const match = href.match(/^(\.\.\/\.\.\/\.\.\/[^#]+)#L(\d+)-L(\d+)$/);
      expect(match).not.toBeNull();
      const [, target, first, last] = match;
      const file = path.normalize(path.join(path.dirname(guidePath), target));
      expect(file).not.toMatch(/^\.\./);
      expect(statSync(path.join(root, file)).isFile()).toBe(true);
      expect(Number(first)).toBeGreaterThan(0);
      expect(Number(last)).toBeGreaterThanOrEqual(Number(first));
      expect(Number(last)).toBeLessThanOrEqual(read(file).trimEnd().split('\n').length);
    }
  }
});

test.each(examples)('$operation has a synthetic request and the response fields the workflow uses', ({ operation, section }) => {
  const example = readExample(section);
  const { request, response } = example;
  expectFields(example, 'request.method request.url request.headers request.body response.status response.body');
  const route = routes[operation];
  expect(request.method).toBe(route?.method ?? templateMethods[operation] ?? 'POST');
  expect(request.headers).toEqual(expect.any(Object));
  expect(Number.isInteger(response.status)).toBe(true);
  expect(response.status).toBeGreaterThanOrEqual(200);
  expect(response.status).toBeLessThan(300);
  expect(request.url).toMatch(/^https:\/\//);
  const url = new URL(request.url);
  if (requestPaths[operation]) expect(url.pathname).toBe(requestPaths[operation]);
  expectFields(Object.fromEntries(url.searchParams), queryFields[operation]);
  if (request.method === 'GET') expect(request.body).toBeNull();
  if (route) {
    expect(url.pathname).toMatch(new RegExp(`^${route.pathname.replace(/\{\w+\}/g, '(?:999999|TEST-[A-Z0-9-]+)')}$`));
    expectFields(request, 'headers.company-id');
  }
  if (rendererOperations.includes(operation)) {
    expect(url.pathname).toBe('/functions/v1/label-renderer');
    expectFields(request, 'headers.content-type headers.authorization headers.x-masarx-renderer-token');
  }

  expectFields(request, requestFields[operation]);
  expectFields(response, responseFields[operation]);
  for (const field of responseMappings[operation] ?? []) expect(response.body).toHaveProperty(field);

  checkSynthetic(example);
  if (operation === 'geo_ai_extract_address_v1') {
    const content = JSON.parse(response.body.choices[0].message.content);
    expectFields(content, 'country_iso2 city district');
    checkSynthetic(content);
  }
  if (operation === 'logestechs_v2_create_shipment_by_email') {
    const extractPaths = Array.from(carrierRoutes.matchAll(
      /'(?:provider_(?:shipment_id|reference_id|tracking_number)|promised_delivery_date)_path', '([^']+)'/g),
    ([, alternatives]) => alternatives.split('|'));
    expect(extractPaths).toHaveLength(4);
    for (const alternatives of extractPaths) {
      expect(alternatives.some((field) =>
        field.split('.').reduce((value, key) => value?.[key], response.body) != null)).toBe(true);
    }
  }
});
