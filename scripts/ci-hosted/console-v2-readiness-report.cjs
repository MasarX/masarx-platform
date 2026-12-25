'use strict';

const { sanitize } = require('./diagnostics.cjs');

const assertionLine = /^(?:Error: )?expect\((?:locator|page|received)\)(?:\.not)?\.(?:toBeAttached|toBeEnabled|toBeHidden|toBeVisible|toContain|toContainText|toHaveAttribute|toHaveCount|toHaveLength|toHaveURL|toHaveValue|toBeGreaterThan)\((?:expected|expectedText|expectedValue|property|pattern)?\) failed$/;
const failureLines = [
  /^(?:Error: )?Unexpected lifecycle edge browser errors:$/,
  /^(?:Error: )?Test timeout of \d+ms exceeded\.?$/,
  /^(?:TimeoutError: )?page\.(?:goto|waitForResponse|waitForSelector): Timeout \d+ms exceeded\.?$/,
  /^(?:(?:TimeoutError|Error): )?locator\.(?:click|fill|setInputFiles): (?:Timeout \d+ms exceeded\.?|Target page, context or browser has been closed)$/,
  /^(?:Error: )?locator\.[a-zA-Z]+: Error: strict mode violation:/,
  /^Failed to load resource: (?:net::ERR_[A-Z_]+|the server responded with a status of [45]\d{2}(?: \((?:Unauthorized|Forbidden|Not Found|Bad Request|Too Many Requests|Internal Server Error|Bad Gateway|Service Unavailable)?\))?)$/,
  /^(?:Error: )?permission denied for function (?:resolve_console_settings_v1|resolve_settings_row_from_policy_context_v1)$/i,
  /^(?:TypeError|ReferenceError|SyntaxError|RangeError): (?:Failed to fetch|Cannot read properties of (?:undefined|null)|Unexpected token)\b/,
  /^(?:Error: )?Expected (?:sidebar link|a toast with text containing|shipment|production Console login module)\b/,
  assertionLine,
];

function safeDiagnosticLine(value) {
  const line = sanitize(value).split(/\r\n|[\n\r\u2028\u2029]/u, 1)[0].trim();
  // Public evidence cannot carry arbitrary browser text, selectors, or assertion payloads.
  const match = failureLines.map(pattern => line.match(pattern)?.[0]).find(Boolean);
  return match === line ? line : `${match ? `${match} ` : ''}[redacted]`;
}

function projectShipmentTable(rows, recipient, createdReference) {
  if (rows === null) return '[shipment table unavailable]';
  const safeCells = new Set(['', '—', '–', '⋯', 'service_type/delivery (missing)']);
  return [`${rows.length} rendered rows`, ...rows.slice(0, 20).map(row => row.map(text => {
    const cell = text.trim();
    if (cell === recipient) return '[test recipient]';
    if (createdReference && cell === createdReference) return '[created shipment reference]';
    return safeCells.has(cell) ? cell : '[redacted]';
  }).join(' | '))].join('\n');
}

function describeCase({ spec, title, line, outcome, error, attachments = [] }) {
  const attachment = name => attachments.find(item => item.name === name)?.body?.toString('utf8');
  const browserErrors = attachment('lifecycle-browser-errors');
  const shipmentTableText = attachment('shipment-table-text');
  return {
    spec, title, line, outcome,
    failureLine: Number(error?.stack?.split(spec + ':')[1]?.match(/^\d+(?=:)/)?.[0]) || null,
    firstErrorLine: error ? safeDiagnosticLine(error.message ?? error.value) : null,
    ...(browserErrors && { browserErrors: browserErrors.split('\n') }),
    ...(shipmentTableText && { shipmentTableText }),
  };
}

module.exports = { describeCase, projectShipmentTable, safeDiagnosticLine };
