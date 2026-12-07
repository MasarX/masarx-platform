const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const {
  checkPr,
  isExemptAuthor,
  isMeaningfulValue,
  loadPrFromEvent,
  prFieldValues,
  prFormatGaps,
  prTitleGaps,
  runCli,
  stripCommentsAndFences,
  stripHtmlComments,
} = require('../../../scripts/ci-hosted/pr-metadata-check.cjs');
const { matchesCriticalPath, readPolicy } = require('../../../scripts/ci-hosted/review-verdict.cjs');

const ROOT = path.resolve(__dirname, '../../..');
const TEMPLATE_PATH = path.join(ROOT, '.github/pull_request_template.md');
const LEGACY_TEMPLATE_PATH = path.join(ROOT, 'pull_request_template.md');
const SCRIPT_PATH = path.join(ROOT, 'scripts/ci-hosted/pr-metadata-check.cjs');

const GOOD_TITLE = 'Enforce PR metadata format in Tier 1 CI';
const GOOD_BODY = [
  'Closes #1844',
  '',
  'What: Enforce PR title and body metadata format in Tier 1 ci-gate.',
  'Why: Catch missing metadata before merge.',
  'Test: Added unit tests under tests/unit/ops/pr-metadata-check.test.js.',
  'Changelog: none',
].join('\n');

describe('PR template location and critical-path coverage', () => {
  test('lives at .github/pull_request_template.md and is removed from repo root', () => {
    expect(fs.existsSync(TEMPLATE_PATH)).toBe(true);
    expect(fs.existsSync(LEGACY_TEMPLATE_PATH)).toBe(false);
  });

  test('rejects untouched .github/pull_request_template.md and accepts filled template', () => {
    const templateText = fs.readFileSync(TEMPLATE_PATH, 'utf8');
    expect(prFormatGaps(templateText)).toEqual(['link', 'What', 'Why', 'Test', 'Changelog']);

    const filled = templateText
      .replace('Closes #<!-- issue number, or Refs #n, or No issue: <reason> -->', 'Refs #1844')
      .replace('<!-- one or two sentences describing the change -->', 'Enforce PR metadata format in ci-gate.')
      .replace('<!-- the reason or who asked -->', 'Required by the engineering standard.')
      .replace('<!-- the test added or check that proves it -->', 'Added Jest unit tests.')
      .replace('<!-- one user-facing line for release notes, or none -->', 'none');
    expect(prFormatGaps(filled)).toEqual([]);
  });

  test('covers pr-metadata-check.cjs and .github/pull_request_template.md in critical-paths.json', () => {
    const policy = readPolicy(require('../../../config/ci/critical-paths.json'));
    expect(matchesCriticalPath(policy, 'scripts/ci-hosted/pr-metadata-check.cjs')).toBe(true);
    expect(matchesCriticalPath(policy, '.github/pull_request_template.md')).toBe(true);
  });

  test('passes built-in --self-check via subprocess', () => {
    const output = execFileSync(process.execPath, [SCRIPT_PATH, '--self-check'], { encoding: 'utf8' });
    expect(output.trim()).toBe('PR metadata self-checks passed');
  });
});

describe('PR title validation', () => {
  test('accepts valid single-line titles up to 70 characters', () => {
    expect(prTitleGaps(GOOD_TITLE)).toEqual([]);
    expect(prTitleGaps('a'.repeat(70))).toEqual([]);
    expect(prTitleGaps('ci: enforce PR metadata format')).toEqual([]);
    expect(prTitleGaps('Draft release notes generator')).toEqual([]);
    expect(prTitleGaps('Fix draft saving and WIP limit display')).toEqual([]);
    expect(prTitleGaps('Save message as draft')).toEqual([]);
    expect(prTitleGaps('Fix pre-draft state')).toEqual([]);
    expect(prTitleGaps('Add api/draft endpoint')).toEqual([]);
    expect(prTitleGaps('Add /draft')).toEqual([]);
    expect(prTitleGaps('Expose /todo')).toEqual([]);
    expect(prTitleGaps('Route /blocked')).toEqual([]);
    expect(prTitleGaps('Support -draft')).toEqual([]);
    expect(prTitleGaps('Pass -wip')).toEqual([]);
  });

  test('rejects empty, over-70-char, multiline, status-tagged, and ISO-dated titles', () => {
    expect(prTitleGaps('')).toEqual(['title is empty']);
    expect(prTitleGaps('   ')).toEqual(['title is empty']);
    expect(prTitleGaps(null)).toEqual(['title is empty']);
    expect(prTitleGaps('a'.repeat(71))).toEqual(['title exceeds 70 characters (71)']);

    for (const multiline of ['Line one\nLine two', '\nLeading break', 'Trailing break\n', '\r\nCRLF', 'Unicode\u2028break']) {
      expect(prTitleGaps(multiline).some(gap => gap.includes('single line'))).toBe(true);
    }

    for (const tagged of [
      '[WIP] Enforce PR format',
      'WIP: Enforce PR format',
      'WIP - Enforce PR format',
      'Draft \u2014 Enforce PR format',
      'DRAFT: Enforce PR format',
      '[Draft] Enforce PR format',
      '(DNM) Enforce PR format',
      'DO NOT MERGE: Enforce PR format',
      'TODO: Enforce PR format',
      'BLOCKED: Enforce PR format',
      'In Progress: Enforce PR format',
      '[TODO] Enforce PR format',
      'Enforce PR format [WIP]',
      'Enforce PR format (draft)',
      'Enforce PR format (blocked)',
      'Enforce PR format - draft',
      'Enforce PR format \u2014 WIP',
      'Enforce PR format: draft',
      'Enforce PR format | DNM',
      'Enforce PR format / draft',
      'WIP',
    ]) {
      expect(prTitleGaps(tagged).some(gap => gap.includes('status tag'))).toBe(true);
    }

    expect(prTitleGaps('Update template 2026-12-07').some(gap => gap.includes('YYYY-MM-DD'))).toBe(true);
  });
});

describe('PR body format validation', () => {
  test('accepts valid single-line, multiline, formatted, and Arabic PR bodies', () => {
    expect(prFormatGaps(GOOD_BODY)).toEqual([]);
    expect(prFormatGaps('No issue: tiny typo fix\n**What:** a\n**Why:** b\n- Test: c\nChangelog: none')).toEqual([]);
    expect(prFormatGaps('Refs MasarX/masarx-platform#1844\nWhat: a\nWhy: b\nTest: c\nChangelog: d')).toEqual([]);

    const multilineBody = [
      '<!-- lead comment -->',
      'Refs #1844',
      '',
      '### What:',
      '',
      '#1844 preserves `**kwargs` and `.github/workflows/**`.',
      '',
      'Why: <!-- context --> Keep **pre-merge** checks honest.',
      'Test:',
      '- npm run test:unit -- --runTestsByPath tests/unit/ops/pr-metadata-check.test.js',
      '**Changelog:** Enforce PR metadata format in Tier 1 CI.',
    ].join('\n');
    expect(prFormatGaps(multilineBody)).toEqual([]);
    const { values } = prFieldValues(multilineBody);
    expect(values.What).toBe('#1844 preserves `**kwargs` and `.github/workflows/**`.');
    expect(values.Why).toBe('Keep **pre-merge** checks honest.');
    expect(values.Changelog).toBe('Enforce PR metadata format in Tier 1 CI.');

    const arabicBody = 'Closes #1844\nWhat: \u062a\u062d\u062f\u064a\u062b \u0642\u0627\u0644\u0628 \u0637\u0644\u0628 \u0627\u0644\u0633\u062d\u0628\nWhy: \u062a\u0648\u062d\u064a\u062f \u0627\u0644\u0641\u062d\u0635\nTest: \u0627\u062e\u062a\u0628\u0627\u0631 \u0627\u0644\u0648\u062d\u062f\u0629\nChangelog: none';
    expect(prFormatGaps(arabicBody)).toEqual([]);
  });

  test('enforces strict issue link boundaries and No issue reason', () => {
    for (const validLink of [
      'Closes #12',
      'Closes #12, #13',
      'Closes #12, Closes #13',
      'Closes #12.',
      'Closes #12. Extra note',
      'Closes org/repo#3 (extra)',
      'Refs org/repo#42; Refs #43',
      'Closes #12: summary',
      '**Closes #12**',
      '**Closes #12.**',
      '**Closes #12**.',
      '**Closes #12, #13**',
      '_Refs #12_',
      '_Closes #12._',
      '**_Closes #12_**',
      '_**Closes #12**_',
    ]) {
      expect(prFormatGaps(`${validLink}\nWhat: a\nWhy: b\nTest: c\nChangelog: none`)).toEqual([]);
    }

    for (const invalidLink of [
      'Closes #0',
      'Closes #00',
      'Closes #012',
      'Closes #12abc',
      'Closes #12_foo',
      'Closes #12-foo',
      'Closes #12/34',
      'Closes #12#34',
      'Closes #12.3',
      'Closes #12.foo',
      'Closes org/repo#0',
      'Refs #0',
      '_Closes #12_foo',
      '**Closes #12abc**',
      'Closes #12**',
      '**Closes #12_',
      'No issue:',
      'No issue: <!-- missing reason -->',
      '**No issue:**',
      'No issue: -',
      'No issue: <br>',
      'No issue: ```md',
    ]) {
      expect(prFormatGaps(`${invalidLink}\nWhat: a\nWhy: b\nTest: c\nChangelog: none`)).toEqual(['link']);
    }
  });

  test('rejects missing sections, HTML comment placeholders, fenced code spoofing, and markup-only values', () => {
    expect(prFormatGaps('## Summary\nTracks #5')).toEqual(['link', 'What', 'Why', 'Test', 'Changelog']);
    expect(prFormatGaps(null)).toEqual(['link', 'What', 'Why', 'Test', 'Changelog']);

    const commented = [
      'Closes #42',
      'What: <!-- fill me -->',
      'Why: real reason',
      'Test:',
      'Changelog: <!--\nmulti-line\ncomment\n-->',
    ].join('\n');
    expect(prFormatGaps(commented)).toEqual(['What', 'Test', 'Changelog']);

    expect(prFormatGaps('Closes #9\nWhat:\n## Notes\nDetails\nWhy: b\nTest: c\nChangelog: none')).toEqual(['What']);
    expect(prFormatGaps('Closes #42\n*What:*\n_Why:_\n**Test:**\n*Changelog:* **\n')).toEqual([
      'What', 'Why', 'Test', 'Changelog',
    ]);

    expect(prFormatGaps('Closes #12\nWhat: <!<!-- x -->-- oops\nWhy: b\nTest: c\nChangelog: none')).toEqual([
      'What', 'Why', 'Test', 'Changelog',
    ]);
    expect(prFormatGaps('Closes #12\nWhat: Strip `<!--` comments\nWhy: b\nTest: c\nChangelog: none')).toEqual([]);

    const fencedFields = [
      'Closes #12',
      'What: Real change',
      '```markdown',
      'Why: demo',
      'Test: demo',
      'Changelog: demo',
      '```',
    ].join('\n');
    expect(prFormatGaps(fencedFields)).toEqual(['Why', 'Test', 'Changelog']);
    expect(prFormatGaps('```markdown\nexample\n```\nCloses #12\nWhat: a\nWhy: b\nTest: c\nChangelog: none')).toEqual(['link']);
    expect(prFormatGaps('Closes #12\nWhat: a\nWhy: b\nTest: c\nChangelog:\n```md\nfoo\n```\n')).toEqual(['Changelog']);

    for (const emptyVal of ['', '   ', '---', '***', '> ---', '[](https://example.invalid)', '![](https://example.invalid/a.png)', '<br>', '<div></div>', '&nbsp;', '&#160;', '&#xA0;', '<!-- comment -->']) {
      expect(isMeaningfulValue(emptyVal)).toBe(false);
    }
    expect(stripHtmlComments('Real text <!<!<!-- x -->-- y -->-- oops')).toBe('Real text ');
    expect(stripCommentsAndFences('``<!-- 1 -->`\nCloses #99\n')).toBe('');
  });

  test('enforces parity hardening for trailing tags, indented/multiline code, outdented fences, and emphasis', () => {
    const fields = 'What: w\nWhy: y\nTest: t\n';

    // Trailing status tags and punctuated/padded tags fail; prose uses pass.
    for (const valid of [
      'Handle todo: items in the parser',
      'Add WIP: prefix detection to titles',
      'Parse status:draft labels',
      'Add api/draft:',
      'Track work in progress limits',
      'Block blocked users',
    ]) {
      expect(prTitleGaps(valid)).toEqual([]);
    }
    for (const tagged of [
      'Update docs DRAFT:',
      'Update docs WIP:',
      'Update docs wip :',
      'Update docs TODO:',
      'Update docs do not merge:',
      'Update docs In Progress:',
      'Update docs - WIP:',
      'Update docs \u2014WIP:',
      'Update docs [WIP].',
      'Update docs[WIP]',
      'Update docs (Draft)!',
      'Update docs [draft] [dnm]',
      'Update docs | draft.',
      'Update docs - in progress',
      '[ WIP ] Update docs',
      '(dnm) Update docs',
      'draft',
    ]) {
      expect(prTitleGaps(tagged).some(gap => gap.includes('status tag'))).toBe(true);
    }

    // Indented code blocks and multi-line inline code spans never supply labels.
    for (const fake of [
      '    Changelog: fake',
      '\tChangelog: fake',
      '- item\n\n      Changelog: fake',
      '> quote\n>\n>     Changelog: fake',
      'Example ``\nChangelog: fake\n``',
      'Example `` `\nChangelog: fake\n` ``',
      'Example ```\nChangelog: fake ```.',
      '> Example ``\n> Changelog: fake\n> ``',
      '> Example `\nChangelog: lazy fake`',
      '- Example ``\n  Changelog: fake\n  ``',
    ]) {
      expect(prFormatGaps(`Closes #12\n${fields}\n${fake}\n`)).toEqual(['Changelog']);
    }

    // Multi-line code spans inside a real field value keep their continuation and preserve `<!--`.
    const spanned = 'Closes #12\nWhat: ``\nWhy: fake\n``\nWhy: real\nTest: t\nChangelog: Add ``--x\n--y`` flags.';
    expect(prFormatGaps(spanned)).toEqual([]);
    expect(prFieldValues(spanned).values).toEqual({
      What: '`` Why: fake ``',
      Why: 'real',
      Test: 't',
      Changelog: 'Add ``--x --y`` flags.',
    });
    const commentInMultilineSpan = 'Closes #12\nWhat: use `a\nb <!-- c` here\nWhy: y\nTest: t\nChangelog: Strip ``<!--\n`` markers.\n';
    expect(prFormatGaps(commentInMultilineSpan)).toEqual([]);
    expect(prFieldValues(commentInMultilineSpan).values.Changelog).toBe('Strip ``<!-- `` markers.');

    // Outdented prose closes list-item and blockquote fences cleanly.
    for (const layout of [
      '- item\n  ```\n  code\nChangelog: Real note.',
      '- item\n\n  ```sh\n  code\n\nChangelog: Real note.',
      '1. item\n   ~~~\n   code\nChangelog: Real note.',
      '> quote\n> ```\n> code\nChangelog: Real note.',
      '- outer\n  - inner\n    ```\n    code\nChangelog: Real note.',
    ]) {
      expect(prFormatGaps(`Closes #12\n${fields}${layout}\n`)).toEqual([]);
      expect(prFieldValues(`Closes #12\n${fields}${layout}\n`).values.Changelog).toBe('Real note.');
    }

    // CommonMark emphasis resolution on the leading issue link line.
    for (const valid of ['****Closes #42****', '***_Closes #42_***', '__**Closes #42**__', '**_Refs #42._**', '*__Closes #42__*']) {
      expect(prFormatGaps(`${valid}\n${fields}Changelog: none`)).toEqual([]);
    }
    for (const invalid of ['****Closes #42**', '**Closes #42', '**Closes #42_**', '`Closes #42`', '\\**Closes #42**', '**Closes #42*']) {
      expect(prFormatGaps(`${invalid}\n${fields}Changelog: none`)).toEqual(['link']);
    }
  });

  test('handles adversarial ReDoS-shaped and deep-container inputs in linear time', () => {
    const start = performance.now();
    expect(isMeaningfulValue('[](' + "'".repeat(2000))).toBe(false);
    expect(isMeaningfulValue('[a](b'.repeat(2000))).toBe(true);
    expect(isMeaningfulValue('<a '.repeat(2000))).toBe(true);
    expect(prFormatGaps('* '.repeat(4000) + 'x')).toEqual(['link', 'What', 'Why', 'Test', 'Changelog']);
    expect(prFormatGaps('- '.repeat(4000) + 'a\n' + '\n'.repeat(4000))).toEqual(['link', 'What', 'Why', 'Test', 'Changelog']);
    expect(prTitleGaps('Update docs ' + ' '.repeat(4000) + 'draft' + ' .!'.repeat(500)).some(gap => gap.includes('70 characters'))).toBe(true);
    expect(performance.now() - start).toBeLessThan(500);
  });
});

describe('Exempt authors and CLI / CI event handling', () => {
  test('exempts only dependency-update bots and enforces publishing app PRs', () => {
    expect(isExemptAuthor('dependabot[bot]')).toBe(true);
    expect(isExemptAuthor('Dependabot[bot]')).toBe(true);
    expect(isExemptAuthor('renovate[bot]')).toBe(true);
    expect(isExemptAuthor('app/dependabot')).toBe(true);
    expect(isExemptAuthor('APP/RENOVATE')).toBe(true);
    expect(isExemptAuthor('tree-publisher[bot]')).toBe(false);
    expect(isExemptAuthor('github-actions[bot]')).toBe(false);
    expect(isExemptAuthor('contributor')).toBe(false);

    expect(checkPr('Bump deps', 'No template', 'dependabot[bot]')).toEqual({ exempt: true, errors: [] });
    expect(checkPr('Bump deps', 'No template', 'tree-publisher[bot]').errors.length).toBeGreaterThan(0);
  });

  test('handles pull_request opened/edited events, non-PR events, and malformed event JSON', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-metadata-cli-'));
    try {
      const writeEvent = (name, payload) => {
        const file = path.join(dir, name);
        fs.writeFileSync(file, JSON.stringify(payload), 'utf8');
        return file;
      };
      const capture = () => {
        const stdout = [];
        const stderr = [];
        return { stdout, stderr, io: { out: line => stdout.push(line), err: line => stderr.push(line) } };
      };

      // Invalid PR metadata on opened/edited fails with exit 1 and actionable errors.
      const badEvent = writeEvent('bad-edited.json', {
        action: 'edited',
        pull_request: {
          title: '[WIP] Bad title 2026-12-07 ' + 'x'.repeat(55),
          body: fs.readFileSync(TEMPLATE_PATH, 'utf8'),
          user: { login: 'tree-publisher[bot]' },
        },
      });
      const bad = capture();
      expect(runCli([], { GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: badEvent }, bad.io)).toBe(1);
      const errText = bad.stderr.join('\n');
      expect(errText).toContain('70 characters');
      expect(errText).toContain('status tag');
      expect(errText).toContain('YYYY-MM-DD');
      for (const expected of ['missing link', "'What:'", "'Why:'", "'Test:'", "'Changelog:'", '.github/pull_request_template.md']) {
        expect(errText).toContain(expected);
      }

      // Corrected metadata on edited event passes with exit 0.
      const goodEvent = writeEvent('good-edited.json', {
        action: 'edited',
        pull_request: {
          title: GOOD_TITLE,
          body: GOOD_BODY,
          user: { login: 'tree-publisher[bot]' },
        },
      });
      const good = capture();
      expect(runCli([], { GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: goodEvent }, good.io)).toBe(0);
      expect(good.stdout.join('\n')).toContain('passed');

      // Dependabot PR skips cleanly with exit 0.
      const botEvent = writeEvent('dependabot.json', {
        action: 'opened',
        pull_request: {
          title: 'Bump actions/checkout',
          body: 'Bumps actions/checkout.',
          user: { login: 'dependabot[bot]' },
        },
      });
      const bot = capture();
      expect(runCli([], { GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: botEvent }, bot.io)).toBe(0);
      expect(bot.stdout.join('\n')).toContain('exempt');

      // Non-PR events (merge_group, push, schedule, workflow_dispatch) skip cleanly with exit 0.
      for (const eventName of ['merge_group', 'push', 'schedule', 'workflow_dispatch']) {
        const skipped = capture();
        expect(runCli([], { GITHUB_EVENT_NAME: eventName }, skipped.io)).toBe(0);
        expect(skipped.stdout.join('\n')).toContain(`non-pull_request event: ${eventName}`);
      }

      // Missing GITHUB_EVENT_PATH or malformed JSON fails closed with exit 2.
      const missingPath = capture();
      expect(runCli([], { GITHUB_EVENT_NAME: 'pull_request' }, missingPath.io)).toBe(2);
      expect(missingPath.stderr.join('\n')).toContain('GITHUB_EVENT_PATH');

      const emptyObj = writeEvent('empty.json', {});
      expect(() => loadPrFromEvent(emptyObj)).toThrow('pull_request');

      const badType = writeEvent('bad-title-type.json', {
        pull_request: { title: 123, body: GOOD_BODY, user: { login: 'tree-publisher[bot]' } },
      });
      const badTypeRes = capture();
      expect(runCli(['--event', badType], {}, badTypeRes.io)).toBe(2);
      expect(badTypeRes.stderr.join('\n')).toContain('pull_request.title');

      // Subprocess execution with --title and --body-file works end-to-end.
      const bodyFile = path.join(dir, 'body.md');
      fs.writeFileSync(bodyFile, GOOD_BODY, 'utf8');
      const sub = spawnSync(process.execPath, [
        SCRIPT_PATH, '--title', GOOD_TITLE, '--body-file', bodyFile, '--author', 'tree-publisher[bot]',
      ], { encoding: 'utf8' });
      expect(sub.status).toBe(0);
      expect(sub.stdout).toContain('passed');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
