const fs = require('node:fs');
const path = require('node:path');
const { environmentSecrets, sanitize } = require('../../../scripts/ci-hosted/diagnostics.cjs');
const { connection, fixtureDirectory } = require('../../../scripts/ci-hosted/fieldops-fixture.cjs');

const [mode, raw, destination, exitCode] = process.argv.slice(2);
const secrets = environmentSecrets();
if (mode === 'fixture') {
  const credentials = connection();
  const { drivers } = JSON.parse(fs.readFileSync(path.join(fixtureDirectory(), 'fieldops-fixture.json'), 'utf8'));
  secrets.push(credentials.SUPABASE_ANON_KEY, credentials.SUPABASE_SERVICE_ROLE_KEY,
    decodeURIComponent(new URL(credentials.DATABASE_URL).password), ...drivers.flatMap(driver => [
      driver.email, driver.password, driver.fullName, driver.trackingNumber,
      ...driver.parcels.map(parcel => parcel.barcode),
    ]));
}
const privateValues = [...new Set(secrets.filter(Boolean).flatMap(value => [
  value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1),
]))];
// The shared sanitizer redacts secrets and email addresses; only fixture names are specific to this evidence.
function redacted(text) {
  return sanitize(text, privateValues)
    .replace(/\b(?:Synthetic Driver [AB]|FieldOps CI (?:Org|Client|Branch|Sender))\b/gi, '[REDACTED_NAME]');
}

function hierarchy(file, DOMParser) {
  if (!fs.existsSync(file)) return null;
  const xml = new DOMParser().parseFromString(fs.readFileSync(file, 'utf8'), 'application/xml');
  const root = xml.documentElement;
  if (!['ViewHierarchy', 'hierarchy'].includes(root.tagName)) return null;
  return Array.from(root.getElementsByTagName('*')).filter(view => view.tagName !== 'html').map(view => {
    const attribute = name => view.getAttribute(name) || '';
    const bounds = attribute('bounds').match(/-?\d+/g)?.map(Number);
    const [x, y, width, height] = bounds?.length === 4
      ? [bounds[0], bounds[1], bounds[2] - bounds[0], bounds[3] - bounds[1]]
      : ['x', 'y', 'width', 'height'].map(name => Number(attribute(name)));
    const type = attribute('class') || view.tagName;
    return {
      type: redacted(type),
      id: redacted(attribute('id') || attribute('resource-id')),
      description: /EditText|TextInput/.test(type) ? '[REDACTED_INPUT]'
        : redacted(attribute('label') || attribute('content-desc') || attribute('text')),
      visibility: attribute('visibility'),
      bounds: [x, y, width, height],
    };
  });
}

async function publishScreenshot(sharp, source, target, views) {
  if (mode === 'smoke') {
    // The signed smoke case runs on a clean emulator and never enters credentials.
    fs.copyFileSync(source, target);
    return;
  }
  if (!views?.length) return;
  // Reconstruct fixture screenshot geometry without reproducing text-entry or keyboard pixels.
  const { width, height } = await sharp(source).metadata();
  const outlines = views.flatMap(({ bounds: [x, y, w, h], visibility }) =>
    w > 0 && h > 0 && !['gone', 'invisible'].includes(visibility)
      ? ['<rect x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '"/>']
      : []);
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height +
    '"><rect width="100%" height="100%" fill="white"/><g fill="none" stroke="#484f58">' +
    outlines.join('') + '</g></svg>';
  await sharp(Buffer.from(svg)).png().toFile(target);
}

async function publish() {
  const sharp = require('sharp');
  const { DOMParser } = require('@xmldom/xmldom');
  fs.mkdirSync(destination, { mode: 0o700 });
  const reportFile = path.join(raw, 'results.json');
  const report = fs.existsSync(reportFile) ? JSON.parse(fs.readFileSync(reportFile, 'utf8')) : {};
  const suites = report.testResults || [];
  const cases = suites.flatMap(suite => suite.assertionResults || []).map((test, i) => ({
    id: 'case-' + (i + 1), name: test.fullName, status: test.status,
    failures: (test.failureMessages || []).map(redacted),
  }));
  fs.writeFileSync(path.join(destination, 'results.json'), JSON.stringify({
    exitCode: Number(exitCode), cases,
    suiteFailures: suites.filter(suite => suite.status === 'failed' && !suite.assertionResults?.length)
      .map(suite => redacted(suite.message || suite.failureMessage)),
  }, null, 2));
  fs.writeFileSync(path.join(destination, 'detox.log'), redacted(fs.readFileSync(path.join(raw, 'detox.log'), 'utf8')));
  const caseEvidence = path.join(raw, 'case-evidence');
  if (fs.existsSync(caseEvidence)) {
    for (const name of fs.readdirSync(caseEvidence)) {
      if (/^(?:smoke|fixture)-[a-z-]+\.json$/.test(name)) {
        fs.copyFileSync(path.join(caseEvidence, name), path.join(destination, name));
      }
    }
  }
  const artifactRoot = path.join(raw, 'artifacts');
  if (!fs.existsSync(artifactRoot)) return;
  let logNumber = 0;
  for (const entry of fs.readdirSync(artifactRoot, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const source = path.join(entry.parentPath, entry.name);
    const testCase = cases.find(test => path.basename(entry.parentPath) === '✗ ' + test.name);
    const targetDirectory = testCase ? path.join(destination, testCase.id) : destination;
    if (entry.name.endsWith('.log')) {
      fs.mkdirSync(targetDirectory, { recursive: true });
      const name = entry.name === 'device.log' ? entry.name : 'record-' + (++logNumber) + '.log';
      fs.writeFileSync(path.join(targetDirectory, name), redacted(fs.readFileSync(source, 'utf8')));
    }
    if (entry.name.endsWith('.png') && mode === 'smoke') {
      fs.mkdirSync(targetDirectory, { recursive: true });
      await publishScreenshot(sharp, source, path.join(targetDirectory, entry.name));
    }
    if (testCase && entry.name === 'testDone.png' && mode === 'fixture') {
      fs.mkdirSync(targetDirectory, { recursive: true });
      const views = hierarchy(path.join(raw, testCase.id + '.xml'), DOMParser);
      await publishScreenshot(sharp, source, path.join(targetDirectory, 'testDone-redacted.png'), views);
    }
  }
  for (const test of cases.filter(test => test.status === 'failed')) {
    const target = path.join(destination, test.id);
    fs.mkdirSync(target, { recursive: true });
    const views = hierarchy(path.join(raw, test.id + '.xml'), DOMParser);
    fs.writeFileSync(path.join(target, 'hierarchy.json'), JSON.stringify({ available: Boolean(views), views }, null, 2));
  }
}

if (require.main === module) {
  publish().catch(() => {
    console.error('Detox evidence preparation failed.');
    process.exitCode = 1;
  });
}
module.exports = { redacted };
