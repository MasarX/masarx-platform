// Spy on the isolation-guarded fs module instead of replacing it with the unguarded actual one.
const fs = require('node:fs');
const actualReadFileSync = fs.readFileSync;
const readFileSync = jest.spyOn(fs, 'readFileSync');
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
const actor = (login, __typename = 'User') => ({ __typename, login });
const connection = nodes => ({ totalCount: nodes.length, nodes, pageInfo: { hasNextPage: false } });
const pull = (number, message, { names = [], oid = sha, body, title = 'Change dispatch', author = actor('contributor') } = {}) => ({
  number, merged: true, title, body: body ?? `Test: unit tests\n\nChangelog:\n${message}`, mergeCommit: { oid }, author,
  labels: connection(labels(...names)),
});

function fixture({
  milestones = [[milestone]], issues = [[]], pulls = [], graphql = response => response,
  tags = tagRows, history = [sha, earlier, previous].join('\n'),
} = {}) {
  return jest.fn((program, args) => {
    if (program === 'git') {
      return args[0] === 'rev-list' ? history : tags;
    }
    expect(args.slice(0, 3)).toEqual(['api', '--hostname', 'github.example']);
    if (args[3] === 'graphql') {
      expect(args.slice(4, 9)).toEqual(['-f', 'owner=example', '-f', 'name=project', '-f']);
      const query = args[9];
      expect(query).toContain('associatedPullRequests(first: 20)');
      expect(query).toContain('author { __typename login }');
      const associations = Object.fromEntries(
        [...query.matchAll(/(c\d+): object\(oid: "([a-f0-9]{40})"\)/g)].map(([, alias, oid]) =>
          [alias, { oid, associatedPullRequests: connection(pulls.filter(pr => pr.mergeCommit?.oid === oid)) }],
        ),
      );
      expect(Object.keys(associations).length).toBeGreaterThan(0);
      return JSON.stringify(graphql({ data: { repository: associations } }, query));
    }
    expect(args.slice(3, 5)).toEqual(['--paginate', '--slurp']);
    switch (args[5]) {
      case `repos/${repo}/milestones?state=all&per_page=100`: return JSON.stringify(milestones);
      case `repos/${repo}/issues?milestone=7&state=closed&per_page=100`: return JSON.stringify(issues);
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
    pull(48, 'Bot change.', { author: actor('dependabot[bot]', 'Bot') }),
    pull(49, '', { body: 'Test: passed\n\n```\nChangelog: sample only\n```' }),
  ];
  const issues = [[issue(90), { ...issue(19), pull_request: {} }], [issue(18, 'bug')]];
  const pulls = [breaking, ...other, fixed, security, added];
  const api = fixture({ issues, pulls });
  const notes = createNotes(env, api);
  const reordered = createNotes(env, fixture({ issues: [...issues].reverse(), pulls: [...pulls].reverse() }));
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

test('chooses the nearest first-parent tag below the release version even when the current tag is absent', () => {
  const notes = createNotes(env, fixture({
    tags: [`v1.1.9 ${after}`, `v1.1.10 ${previous}`, `v1.10.0 ${earlier}`].join('\n'),
  }));
  expect(notes).toContain(`- Full Diff: [v1.1.10...${tag}](${base}/compare/v1.1.10...${tag})`);
});

test.each([
  'Changelog: Show shipment details.',
  '**Changelog:** Show shipment details.',
  '## Changelog\nShow shipment details.',
  '### Changelog:\r\n\r\n- Show shipment details.',
  '## Changelog: ###\nShow shipment details.',
])('publishes a changelog in %j', body => {
  const notes = createNotes(env, fixture({ pulls: [pull(29, '', { body })] }));
  expect(notes).toContain(`- Show shipment details. ([#29](${base}/pull/29))`);
});

test.each([
  [
    'Changelog:\nFieldOps: keep amounts left-to-right in Arabic layouts.',
    'FieldOps&#58; keep amounts left-to-right in Arabic layouts.',
  ],
  [
    'Changelog:\n- FieldOps: reload the latest saved incident in the incident sheet.',
    'FieldOps&#58; reload the latest saved incident in the incident sheet.',
  ],
  [
    '## Changelog\n\nConsole V2: show shipment status details.',
    'Console V2&#58; show shipment status details.',
  ],
  [
    'Changelog:\nSee https://example.invalid/guide for release details.',
    'See https&#58;//example.invalid/guide for release details.',
  ],
])('preserves multi-line colon-containing changelog %j', (body, rendered) => {
  const notes = createNotes(env, fixture({ pulls: [pull(29, '', { body })] }));
  expect(notes).toContain(`- ${rendered} ([#29](${base}/pull/29))`);
});

test.each([
  'Search: metadata marker',
  '**Risks:** metadata marker',
  'Follow-up / QA: metadata marker',
  '### Evidence\nmetadata marker',
  'Evidence\n========\nmetadata marker',
  'Closes #18',
  'Closes: #18',
  'Refs example/project#18',
  'Co-authored-by: Synthetic Bot',
  '---',
])('stops an empty changelog at the next section %j', next => {
  const body = `Changelog: <!-- write one user-facing line -->\n\n${next}\nKeep out of the release.`;
  const notes = createNotes(env, fixture({ pulls: [pull(29, '', { body })] }));
  expect(notes).not.toContain('/pull/29');
  expect(notes).not.toMatch(/metadata marker|Keep out of the release/);
});

test.each(['`none`', '*none*', '__none__', '"none."', '**n/a**', 'none.', '`none` (internal)'])(
  'skips the changelog placeholder %j',
  placeholder => {
    const notes = createNotes(env, fixture({ pulls: [pull(29, placeholder)] }));
    expect(notes).not.toContain('/pull/29');
  },
);

test('matches both canonical and suffixed GitHub GraphQL bot logins case-insensitively', () => {
  const pulls = [
    pull(29, 'Excluded Dependabot.', { author: actor('dependabot', 'Bot') }),
    pull(30, 'Excluded Renovate.', { author: actor('Renovate', 'Bot') }),
    pull(31, 'Excluded suffixed Bot.', { author: actor('Dependabot[BOT]', 'Bot') }),
    pull(32, 'Keep a user with the same login.', { author: actor('dependabot') }),
    pull(33, 'Keep changes from a deleted author.', { author: null }),
  ];
  const notes = createNotes(env, fixture({ pulls }));
  expect(notes).not.toMatch(/Excluded|\/pull\/(?:29|30|31)\b/);
  expect(notes).toContain('Keep a user with the same login.');
  expect(notes).toContain('Keep changes from a deleted author.');
});

test('links only same-repository closed issues outside comments and fenced examples', () => {
  const body = [
    'Closes: #18. Fixes: Example/Project#20. Resolves example/other#21.',
    '~~~markdown\r', 'Closes: #22\r', '~~~~\r',
    '````', '<!-- example comment without a closer', 'Closes #22', '````',
    '<!-- Closes #22 -->', '## Changelog', 'Restore dispatch controls.',
    '```', 'Closes #22',
  ].join('\n');
  const issues = [[issue(18), issue(20, 'bug'), issue(21, 'security'), issue(22, 'security')]];
  const notes = createNotes(env, fixture({ issues, pulls: [pull(29, '', { body })] }));
  expect(notes).toContain(
    `## Fixed\n\n- Restore dispatch controls. ([#29](${base}/pull/29), [#18](${base}/issues/18), [#20](${base}/issues/20))`,
  );
  expect(notes).not.toContain('## Security');
});

test('looks up only commits in the release range in bounded GraphQL batches', () => {
  const commits = [sha, ...Array.from({ length: 51 }, (_, index) => (index + 1).toString(16).padStart(40, '0'))];
  const batches = [];
  const notes = createNotes(env, fixture({
    history: [...commits, previous, after].join('\n'),
    pulls: [pull(29, 'First batch.'), pull(30, 'Last batch.', { oid: commits.at(-1) }), pull(31, 'Before the cut.', { oid: previous })],
    graphql: response => {
      const objects = Object.values(response.data.repository);
      batches.push(objects.map(object => object.oid));
      if (objects[0].oid === sha) {
        objects[0].associatedPullRequests = connection([
          ...objects[0].associatedPullRequests.nodes,
          { ...pull(32, 'Open change.'), merged: false, mergeCommit: null },
          pull(33, 'Merged elsewhere.', { oid: after }),
        ]);
      }
      return response;
    },
  }));
  expect(batches.map(batch => batch.length)).toEqual([25, 25, 2]);
  expect(batches.flat()).toEqual(commits);
  expect(notes).toContain('First batch.');
  expect(notes).toContain('Last batch.');
  expect(notes).not.toMatch(/Before the cut|Open change|Merged elsewhere/);
});

test('skips GraphQL entirely when a lower version tag is at the same commit', () => {
  const api = fixture({ tags: `v1.1.0 ${sha}` });
  expect(createNotes(env, api)).toContain(`- Full Diff: [v1.1.0...${tag}]`);
  expect(api.mock.calls.some(([, args]) => args[3] === 'graphql')).toBe(false);
});

test('renders external text as plain text and creates links only from trusted repository coordinates', () => {
  const unsafe = 'Update [click](https://example.invalid) <img> @everyone ${{ github.token }} | `command`';
  const notes = createNotes(env, fixture({
    milestones: [[{ ...milestone, description: `Goal: ${unsafe}\n## Injected heading`, html_url: 'https://example.invalid' }]],
    issues: [[{ ...issue(18), html_url: 'https://example.invalid' }]],
    pulls: [pull(29, unsafe)],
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
])('fails closed on %s', (_name, variables, metadata, error) => {
  expect(() => createNotes(variables, fixture(metadata))).toThrow(error);
});

test.each([
  ['GraphQL errors alongside data', response => ({ ...response, errors: [{ message: 'unavailable' }] }), /invalid pull request batch/],
  ['a missing alias', response => { delete response.data.repository.c0; return response; }, /incomplete pull request associations/],
  ['the wrong commit', response => { response.data.repository.c0.oid = previous; return response; }, /incomplete pull request associations/],
  ['a truncated association page', response => {
    response.data.repository.c0.associatedPullRequests.pageInfo.hasNextPage = true;
    return response;
  }, /incomplete pull request associations/],
  ['a short association count', response => {
    response.data.repository.c0.associatedPullRequests.totalCount++;
    return response;
  }, /incomplete pull request associations/],
  ['truncated labels', response => {
    response.data.repository.c0.associatedPullRequests.nodes[0].labels.totalCount++;
    return response;
  }, /incomplete release metadata for pull request #29/],
])('fails closed when a commit batch returns %s', (_name, graphql, error) => {
  expect(() => createNotes(env, fixture({ pulls: [pull(29, 'A change.')], graphql }))).toThrow(error);
});

test('fails closed if a later association batch command fails', () => {
  const commits = [sha, ...Array.from({ length: 25 }, (_, index) => (index + 1).toString(16).padStart(40, '0'))];
  const failure = new Error('Reading release metadata from GitHub failed (1).');
  const graphql = jest.fn(response => response).mockImplementationOnce(response => response).mockImplementationOnce(() => {
    throw failure;
  });
  const api = fixture({ graphql, history: [...commits, previous].join('\n'), pulls: [pull(29, 'First batch.')] });
  expect(() => createNotes(env, api)).toThrow(failure);
  expect(graphql).toHaveBeenCalledTimes(2);
});

const releaseConfig = () => JSON.parse(actualReadFileSync(path.resolve(__dirname, '../../../.github/release.yml'), 'utf8'));

test('normalizes configured author and label names before matching', () => {
  const config = releaseConfig();
  config.changelog.exclude.authors = ['DePeNdAbOt'];
  config.changelog.exclude.labels = ['IGNORE-FOR-RELEASE'];
  config.changelog.categories[0].labels = ['SECURITY'];
  readFileSync.mockReturnValueOnce(JSON.stringify(config));
  const pulls = [
    pull(29, 'Excluded bot.', { author: actor('dependabot', 'Bot') }),
    pull(30, 'Excluded by label.', { names: ['Ignore-For-Release'] }),
    pull(31, 'Limited dispatch access.', { names: ['Security'] }),
  ];
  const notes = createNotes(env, fixture({ pulls }));
  expect(notes).toContain('## Security\n\n- Limited dispatch access.');
  expect(notes).not.toContain('Excluded');
});

test.each([
  ['malformed syntax', () => '{', /JSON-compatible YAML/],
  ['wrong label type', config => { config.changelog.exclude.labels = 'chore'; }, /exclude\.labels/],
  ['wrong author type', config => { config.changelog.exclude.authors = [12]; }, /exclude\.authors/],
  ['unknown category title', config => { config.changelog.categories[0].title = 'Unknown'; }, /categories\[0\]\.title/],
  ['missing catch-all', config => { config.changelog.categories.at(-1).labels = ['feature']; }, /only catch-all/],
])('fails before reading Git or GitHub metadata on %s in the release config', (_name, change, error) => {
  const config = releaseConfig();
  readFileSync.mockReturnValueOnce(change(config) ?? JSON.stringify(config));
  const api = fixture();
  expect(() => createNotes(env, api)).toThrow(error);
  expect(api).not.toHaveBeenCalled();
});

test('propagates a failed metadata command without producing release notes', () => {
  const api = fixture();
  expect(() => createNotes(env, (program, args) => {
    if (program === 'gh') throw new Error('Reading release metadata from GitHub failed (1).');
    return api(program, args);
  })).toThrow('Reading release metadata from GitHub failed (1).');
});
