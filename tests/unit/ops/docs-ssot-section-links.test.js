const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { lintDocEntry, runLint } = require('../../../scripts/tooling/docs-ssot-lint');

test('checks same-file and cross-file Markdown section links', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-sections-'));
  try {
    fs.writeFileSync(path.join(root, 'source.md'), [
      '# Local section',
      '[Local](#local-section)',
      '[Cross-file](guide.md#hello-world)',
      '[Repeat](guide#hello-world-1)',
      '[Named](guide.md#manual-anchor)',
      '[Inline heading](guide.md#inline-formatting)',
      '[Missing local](#missing)',
      '[Missing in guide](guide.md#inside-a-fence)',
      '[Commented heading](guide.md#inside-a-comment)',
      '[Commented name](guide.md#commented-anchor)',
      '[Line](guide.md?plain=1#L1-L2)',
      '[External](https://example.invalid/guide#missing)',
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'guide.md'), [
      '# Hello, World!',
      '# Hello, World!',
      '# Inline <em>formatting</em><!-- internal note -->',
      '<!--',
      '# Inside a comment',
      '<a name="commented-anchor"></a>',
      '--> <a name="manual-anchor"></a>',
      '~~~markdown',
      '# Inside a fence',
      '~~~',
    ].join('\n'));
    expect(lintDocEntry(root, { path: 'source.md', checkLinks: true })).toEqual([
      'source.md: broken_section_link "#missing"',
      'source.md: broken_section_link "guide.md#inside-a-fence"',
      'source.md: broken_section_link "guide.md#inside-a-comment"',
      'source.md: broken_section_link "guide.md#commented-anchor"',
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rejects local documentation links outside the checkout', () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-checkout-'));
  try {
    const root = path.join(fixture, 'repo');
    const sibling = path.join(fixture, 'repo-sibling');
    const sourcePath = 'docs/source.md';
    const configPath = 'registry.json';
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    fs.mkdirSync(path.join(root, '..notes'));
    fs.mkdirSync(sibling);
    fs.writeFileSync(path.join(root, '..notes', 'guide.md'), '# Guide\n');
    fs.writeFileSync(path.join(sibling, 'guide.md'), '# Guide\n');
    fs.symlinkSync(sibling, path.join(root, 'external'), 'junction');
    fs.writeFileSync(path.join(root, configPath), JSON.stringify({
      docs: [{ path: sourcePath, checkLinks: true }],
    }));
    fs.writeFileSync(path.join(root, sourcePath), [
      '[Sibling](../../repo-sibling/guide.md)',
      '[Symlink section](../external/guide#guide)',
      '[Symlink line](../external/guide.md#L1)',
      '[Parent directory within the checkout](../..notes/guide.md#guide)',
    ].join('\n'));

    expect(runLint({ rootDir: root, configPath }).issues).toEqual([
      'docs/source.md: local_link_outside_repo "../../repo-sibling/guide.md"',
      'docs/source.md: local_link_outside_repo "../external/guide#guide"',
      'docs/source.md: local_link_outside_repo "../external/guide.md#L1"',
    ]);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});
