const fs = require('node:fs');
const path = require('node:path');
const { check, readBaseline, scanSource } = require('../../scripts/tooling/i18n-literal-guard');

const previewPath = 'apps/fieldops/src/mobile-v2-preview-screen.tsx';
const source = fs.readFileSync(path.join(__dirname, '../..', previewPath), 'utf8');
const findings = scanSource(source, previewPath);
const allowance = readBaseline().entries.get(previewPath);

test('the FieldOps preview allowance equals its scanned literal count', () => {
  expect(allowance ?? 0).toBe(findings.length);
});

test('the literal guard rejects one extra FieldOps preview literal', () => {
  const withLiteral = scanSource(source + '\nconst i18nGuardRegression = <Text>New preview text</Text>;\n', previewPath);
  const baseline = {
    entries: allowance === undefined ? new Map() : new Map([[previewPath, allowance]]),
    problems: [],
  };

  expect(withLiteral).toHaveLength(findings.length + 1);
  expect(check(new Map([[previewPath, withLiteral]]), baseline)).toEqual([
    expect.stringContaining(`${previewPath}:`),
  ]);
});
