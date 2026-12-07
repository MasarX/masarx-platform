const { readFileSync } = require('node:fs');
const path = require('node:path');
const yaml = require('yaml');
const { createNotes } = require('../../../scripts/ci-hosted/milestone-release-notes.cjs');

const repo = 'example/project';
const server = 'https://github.example';
const base = `${server}/${repo}`;
const tag = 'v1.2.0';
const sha = 'a'.repeat(40);
const earlier = 'b'.repeat(40);
const previous = 'c'.repeat(40);
const after = 'd'.repeat(40);
const env = {
  GITHUB_REPOSITORY: repo, GITHUB_SERVER_URL: server, GH_TOKEN: 'synthetic',
  RELEASE_TAG: tag, RELEASE_SHA: sha, CANDIDATE_TAG: `${tag}-rc.2`,
  STAGING_RUN: '42', STAGING_ATTEMPT: '2', LANDING_DIGEST: 'e'.repeat(64),
};
const milestone = { number: 7, title: tag, description: 'Goal: Make dispatch easier.\nShips when: All checks pass.' };
const tagRows = [
  `v1.0.0 ${after}`,
  `v1.1.0 ${after} ${previous}`,
  `v1.2.0-rc.1 ${earlier}`,
  `${tag} ${sha}`,
  `v1.3.0 ${sha}`,
].join('\n');
const labels = (...names) => names.map(name => ({ name }));
const issue = (number, ...names) => ({ number, state: 'closed', labels: labels(...names) });
const pull = (number, message, { names = [], oid = sha, body, title = 'Change dispatch', author = 'contributor' } = {}) => ({
  number, title, body: body ?? `Test: unit tests\n\nChangelog:\n${message}`, mergeCommit: { oid }, author: { login: author },
  labels: { nodes: labels(...names), labelPage: { hasNextPage: false } },
});
const prPage = (nodes, hasNextPage) => ({ data: { repository: { pullRequests: { nodes, pageInfo: { hasNextPage } } } } });

function fixture({
  milestones = [[milestone]], issues = [[]], pullPages = [prPage([], false)],
  tags = tagRows, history = [sha, earlier, previous].join('\n'),
} = {}) {
  return jest.fn((program, args) => {
    if (program === 'git') {
      return args[0] === 'rev-list' ? history : tags;
    }
    expect(args.slice(0, 5)).toEqual(['api', '--hostname', 'github.example', '--paginate', '--slurp']);
    switch (args[5]) {
      case `repos/${repo}/milestones?state=all&per_page=100`: return JSON.stringify(milestones);
      case `repos/${repo}/issues?milestone=7&state=closed&per_page=100`: return JSON.stringify(issues);
      case 'graphql': return JSON.stringify(pullPages);
      default: throw new Error('Unexpected fixture command');
    }
  });
}

test('uses GitHub release categories and fetches the generator at the verified SHA', () => {
  const root = path.resolve(__dirname, '../../..');
  const parse = file => yaml.parse(readFileSync(path.join(root, file), 'utf8'));
  const { changelog } = parse('.github/release.yml');
  expect(changelog.categories.map(({ title }) => title)).toEqual(['Security', 'Breaking & Upgrade Notes', 'Fixed', 'Added']);
  expect(changelog.categories.map(({ labels: qualifiers }) => qualifiers)).toEqual([
    expect.arrayContaining(['security', 'vulnerability']), expect.arrayContaining(['breaking', 'upgrade']),
    expect.arrayContaining(['bug', 'fix']), ['*'],
  ]);
  expect(changelog.exclude.labels).toContain('ignore-for-release');
  expect(changelog.exclude.authors).toEqual(expect.arrayContaining(['dependabot[bot]', 'renovate[bot]']));
  const { publish } = parse('.github/workflows/release-on-tag.yml').jobs;
  expect(publish.steps[0].with).toMatchObject({
    ref: '${{ needs.verify.outputs.sha }}', 'fetch-depth': 0, 'persist-credentials': false,
  });
  expect(publish.steps[0].with['sparse-checkout'].split('\n')).toEqual(expect.arrayContaining([
    '.github/release.yml', 'scripts/ci-hosted/milestone-release-notes.cjs',
  ]));
  for (const { run } of publish.steps) if (run) expect(run).not.toContain('${{');
  const publication = publish.steps.at(-1).run;
  expect(publication.indexOf('node scripts/ci-hosted/milestone-release-notes.cjs > release/notes.md'))
    .toBeLessThan(publication.indexOf('gh release create'));
  expect(publication).toContain('--notes-file release/notes.md');
});

test('renders the release range and milestone pages in a stable order with the exact staging receipt', () => {
  const added = pull(31, '', { oid: earlier, body: '<!-- Changelog: hidden -->\r\n**Changelog:** Add a dispatch view.' });
  const fixed = pull(29, '', { body: 'Closes #18\n\nChangelog:\n- Restore the dispatch view.' });
  const breaking = pull(37, 'Reconfigure dispatch.', { names: ['upgrade'] });
  const security = pull(39, 'Limit dispatch access.', { names: ['security', 'breaking-change', 'bug'] });
  const other = [
    pull(44, '  NoNe.  '), pull(45, 'Out of range.', { oid: previous }),
    pull(46, 'Not shipped.', { oid: after }), pull(47, 'Excluded.', { names: ['ignore-for-release'] }),
    pull(48, 'Bot change.', { author: 'dependabot[bot]' }),
    pull(49, '', { body: 'Test: passed\n\n```\nChangelog: sample only\n```' }),
  ];
  const issues = [[issue(90), { ...issue(19), pull_request: {} }], [issue(18, 'bug')]];
  const api = fixture({ issues, pullPages: [prPage([breaking, ...other, fixed], true), prPage([security, added], false)] });
  const notes = createNotes(env, api);
  const reordered = createNotes(env, fixture({
    issues: [...issues].reverse(), pullPages: [prPage([added, security], true), prPage([fixed, ...other, breaking], false)],
  }));
  expect(notes).toBe(reordered);
  expect(notes.match(/^## .+$/gm)).toEqual([
    '## Highlights', '## Added', '## Fixed', '## Breaking & Upgrade Notes', '## Security',
    '## Milestone & Full Diff', '## Staging archive',
  ]);
  expect(notes).toContain('## Highlights\n\nMake dispatch easier.');
  expect(notes).toContain(`## Added\n\n- Add a dispatch view. ([#31](${base}/pull/31))`);
  expect(notes).toContain(`## Fixed\n\n- Restore the dispatch view. ([#29](${base}/pull/29), [#18](${base}/issues/18))`);
  expect(notes).toContain(`- Closed issues (2): [#18](${base}/issues/18), [#90](${base}/issues/90)`);
  expect(notes).toContain(`- Milestone: [${tag}](${base}/milestone/7)`);
  expect(notes).toContain(`- Full Diff: [v1.1.0...${tag}](${base}/compare/v1.1.0...${tag})`);
  expect(notes).toContain(`Staging-qualified Landing archive from ${tag}-rc.2 (${sha}), staging run 42 attempt 2, SHA-256 ${env.LANDING_DIGEST}. The archive contains staging settings.`);
  expect(notes).not.toMatch(/#(?:44|45|46|47|48|49)\b|Ships when|hidden/);
});

test('omits empty categories and uses commit history for the first version', () => {
  const notes = createNotes(env, fixture({ tags: `${tag} ${sha}` }));
  expect(notes.match(/^## .+$/gm)).toEqual(['## Highlights', '## Milestone & Full Diff', '## Staging archive']);
  expect(notes).toContain('- Closed issues: 0');
  expect(notes).toContain(`- Commit history: [${tag}](${base}/commits/${tag})`);
});

test('renders external text as plain text and creates links only from trusted repository coordinates', () => {
  const unsafe = 'Update [click](https://example.invalid) <img> @everyone ${{ github.token }} | `command`';
  const notes = createNotes(env, fixture({
    milestones: [[{ ...milestone, description: `Goal: ${unsafe}\n## Injected heading`, html_url: 'https://example.invalid' }]],
    issues: [[{ ...issue(18), html_url: 'https://example.invalid' }]],
    pullPages: [prPage([pull(29, unsafe)], false)],
  }));
  expect(notes).toContain('&#91;click&#93;(https&#58;//example.invalid) &#60;img&#62; &#64;everyone');
  expect(notes).not.toMatch(/\]\(https:\/\/example\.invalid|<img>|@everyone|^## Injected heading/m);
});

test.each([
  ['receipt', { ...env, CANDIDATE_TAG: 'v1.0.0-rc.2' }, {}, /receipt/],
  ['token', { ...env, GH_TOKEN: '' }, {}, /token/],
  ['missing milestone', env, { milestones: [[]] }, /unique milestone/],
  ['duplicate milestone', env, { milestones: [[milestone, milestone]] }, /unique milestone/],
  ['missing goal', env, { milestones: [[{ ...milestone, description: '<!-- Goal: secret -->' }]] }, /goal or description/],
  ['invalid issue page', env, { issues: [{ message: 'unavailable' }] }, /issue pages/],
  ['incomplete PR pages', env, { pullPages: [prPage([], true)] }, /incomplete merged/],
])('fails closed on %s', (_name, variables, metadata, error) => {
  expect(() => createNotes(variables, fixture(metadata))).toThrow(error);
});

test('propagates a failed metadata command without producing release notes', () => {
  const api = fixture();
  expect(() => createNotes(env, (program, args) => {
    if (program === 'gh') throw new Error('Reading release metadata from GitHub failed (1).');
    return api(program, args);
  })).toThrow('Reading release metadata from GitHub failed (1).');
});
