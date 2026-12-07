const { spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const version = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const commit = /^[a-f0-9]{40}$/;
const repository = /^[a-z\d-]+\/(?!\.{1,2}$)[\w.-]+$/i;
const headings = ['Added', 'Fixed', 'Breaking & Upgrade Notes', 'Security'];
const pullRequestBatchSize = 25;
const metadataField = /^(?:\*\*|__|[*_])?(?:what|why|tests?|testing|changelog|search(?:\s+summary)?|risks?|follow[- ]up(?:\s*\/\s*qa)?|evidence|verification|changed\s+assertions|assertions\s+changed|critical[- ]paths?(?:\s+note)?|no\s+issue|refs?|references?|links?|notes?|rollout|rollback|classification|summary|scope|context|co-authored-by|signed-off-by)(?:\*\*|__|[*_])?[ \t]*:(?:[ \t*_\r]|$)/i;
const closingBoundary = /^(?:\*\*|__|[*_])?(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?)(?:\*\*|__|[*_])?(?::(?:\*\*|__|[*_])?[ \t]*|[ \t]+)(?:[\w.-]+\/[\w.-]+)?#\d+/i;
const thematicBreak = /^(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

function isNumber(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function plainText(value) {
  return value.replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ').replace(/\s+/g, ' ').trim();
}

function markdownText(value) {
  return plainText(value)
    .replace(/[&<>"\[\]`*_~!\\@:#|]/g, character => `&#${character.charCodeAt(0)};`)
    .replace(/\bwww\./gi, prefix => prefix.slice(0, -1) + '&#46;');
}

function withoutComments(value) {
  return value.replace(/<!--[\s\S]*?(?:-->|$)/g, '');
}

function pullRequestProse(body) {
  // A closing fence uses the same marker character and at least the opening fence's length.
  return body.replace(/<!--[\s\S]*?(?:-->|(?![\s\S]))|^ {0,3}((`|~)\2{2,})[^\r\n]*(?:\r?\n|$)[\s\S]*?(?:^ {0,3}\1\2*[ \t]*\r?$|(?![\s\S]))/gm, '');
}

function isChangelogBoundary(nextLine, underline) {
  if (!nextLine) return false;
  if (thematicBreak.test(nextLine)) return true;
  if (/^[-*+][ \t]+/.test(nextLine)) return false;
  return /^#{1,6}(?:[ \t]|$)/.test(nextLine) ||
    metadataField.test(nextLine) ||
    closingBoundary.test(nextLine) ||
    /^[ \t]{0,3}(?:=+|-+)[ \t]*$/.test(underline ?? '');
}

function changelog(prose) {
  const field = prose.match(/^[ \t]*(?:#{1,6}[ \t]+Changelog(?:[ \t]*:)?(?:[ \t]+#+)?[ \t]*\r?$|(?:#{1,6}[ \t]+)?(?:\*\*|__)?Changelog(?:\*\*|__)?[ \t]*:(?:\*\*|__)?[ \t]*([^\r\n]*))/im);
  if (!field) return '';

  let value = field[1]?.trim();
  if (!value) {
    const [nextLine, underline] = prose.slice(field.index + field[0].length).trimStart().split(/\r?\n/, 2);
    if (isChangelogBoundary(nextLine, underline)) return '';
    value = nextLine;
  }
  const line = plainText(value.replace(/^[-*+]\s+/, ''));
  const sentinel = line.replace(/^[\p{P}\p{S}\s]+/u, '');
  return line === '-' || /^(?:none|n\/a|na|nil)(?:[\p{P}\p{S}\s]*|[\s`*_]*[([:\-–—].*)$/iu.test(sentinel) ? '' : line;
}

function linkedIssueNumbers(prose, repo) {
  const references = prose.matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?::[ \t]*|[ \t]+)(?:([\w.-]+\/[\w.-]+))?#(\d+)\b/gi);
  return [...new Set(Array.from(references)
    .filter(([, target]) => !target || target.toLowerCase() === repo.toLowerCase())
    .map(([, , number]) => Number(number)))].sort((left, right) => left - right);
}

function isExcludedAuthor(author, excluded) {
  const login = author?.login.toLowerCase();
  return excluded.includes(login) ||
    (author?.__typename === 'Bot' && !login.endsWith('[bot]') && excluded.includes(login + '[bot]'));
}

function labelNames(labels) {
  requireValue(Array.isArray(labels) && labels.every(label => typeof label?.name === 'string'),
    'GitHub returned invalid release labels.');
  return labels.map(label => label.name.toLowerCase());
}

function configObject(value, keys, field) {
  requireValue(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)),
  `Invalid .github/release.yml ${field}: expected ${keys.join(', ')}.`);
  return value;
}

function configStrings(value, field) {
  requireValue(Array.isArray(value) && value.every(entry => typeof entry === 'string' && entry.trim()),
    `Invalid .github/release.yml ${field}: expected a list of non-empty strings.`);
  return value.map(entry => entry.trim().toLowerCase());
}

function readReleaseConfig() {
  // JSON syntax is valid YAML and lets both GitHub and Node read the same category configuration.
  const source = readFileSync(path.resolve(__dirname, '../../.github/release.yml'), 'utf8');
  let file;
  try {
    file = JSON.parse(source);
  } catch {
    throw new Error('Invalid .github/release.yml: expected JSON-compatible YAML.');
  }
  const { changelog: config } = configObject(file, ['changelog'], 'root');
  const { categories, exclude } = configObject(config, ['categories', 'exclude'], 'changelog');
  configObject(exclude, ['labels', 'authors'], 'changelog.exclude');
  requireValue(Array.isArray(categories) && categories.length > 0,
    'Invalid .github/release.yml changelog.categories: expected a non-empty list.');
  const usedHeadings = new Set();
  const normalizedCategories = categories.map((category, index) => {
    const field = `changelog.categories[${index}]`;
    const { title, labels } = configObject(category, ['title', 'labels'], field);
    requireValue(headings.includes(title) && !usedHeadings.has(title),
      `Invalid .github/release.yml ${field}.title: expected a unique release heading.`);
    usedHeadings.add(title);
    const qualifiers = configStrings(labels, `${field}.labels`);
    const last = index === categories.length - 1;
    requireValue(last ? qualifiers.length === 1 && qualifiers[0] === '*' : qualifiers.length > 0 && !qualifiers.includes('*'),
      `Invalid .github/release.yml ${field}.labels: the final category must be the only catch-all.`);
    return { title, labels: qualifiers };
  });
  return {
    categories: normalizedCategories,
    exclude: {
      labels: configStrings(exclude.labels, 'changelog.exclude.labels'),
      authors: configStrings(exclude.authors, 'changelog.exclude.authors'),
    },
  };
}

function versionParts(tag) {
  return tag.slice(1).split('.').map(part => BigInt(part));
}

function earlierVersion(name, releaseVersion) {
  const parts = versionParts(name);
  const difference = parts.findIndex((part, index) => part !== releaseVersion[index]);
  return difference !== -1 && parts[difference] < releaseVersion[difference];
}

function gitReleaseScope(sha, tag, git) {
  const history = git('rev-list', '--first-parent', sha).trim().split('\n');
  requireValue(history[0] === sha && history.every(oid => commit.test(oid)), 'Release history is invalid.');
  const tags = new Map();
  const releaseVersion = versionParts(tag);
  const rows = git('for-each-ref', '--sort=version:refname',
    '--format=%(refname:lstrip=2) %(objectname) %(*objectname)', 'refs/tags');
  for (const row of rows.trim().split('\n')) {
    const [name, object, peeled] = row.trim().split(' ');
    if (version.test(name) && earlierVersion(name, releaseVersion)) tags.set(peeled || object, name);
  }
  const previousIndex = history.findIndex(oid => tags.has(oid));
  return {
    previousTag: previousIndex === -1 ? null : tags.get(history[previousIndex]),
    releaseCommits: previousIndex === -1 ? history : history.slice(0, previousIndex),
  };
}

function completeConnection(connection) {
  return Array.isArray(connection?.nodes) && connection.nodes.length === connection.totalCount &&
    connection.pageInfo?.hasNextPage === false;
}

function readReleasePulls(repo, commits, query) {
  const [owner, name] = repo.split('/');
  const pulls = new Map();
  for (let offset = 0; offset < commits.length; offset += pullRequestBatchSize) {
    const batch = commits.slice(offset, offset + pullRequestBatchSize);
    const objects = batch.map((oid, index) => `
      c${index}: object(oid: "${oid}") {
        ... on Commit {
          oid
          associatedPullRequests(first: 20) {
            totalCount pageInfo { hasNextPage }
            nodes {
              number merged title body author { __typename login } mergeCommit { oid }
              labels(first: 100) { totalCount pageInfo { hasNextPage } nodes { name } }
            }
          }
        }
      }
    `);
    const response = query('-f', `owner=${owner}`, '-f', `name=${name}`, '-f', `query=
      query($owner: String!, $name: String!) {
        repository(owner: $owner, name: $name) { ${objects.join('\n')} }
      }
    `);
    requireValue(!response?.errors && response?.data?.repository,
      `GitHub returned an invalid pull request batch starting at commit ${batch[0]}.`);
    for (const [index, oid] of batch.entries()) {
      const object = response.data.repository[`c${index}`];
      const connection = object?.associatedPullRequests;
      requireValue(object?.oid === oid && completeConnection(connection),
        `GitHub returned incomplete pull request associations for commit ${oid}.`);
      for (const pr of connection.nodes) {
        requireValue(isNumber(pr?.number) && typeof pr.merged === 'boolean' &&
          (pr.merged ? commit.test(pr.mergeCommit?.oid) : pr.mergeCommit === null),
        `GitHub returned an invalid pull request association for commit ${oid}.`);
        if (!pr.merged || pr.mergeCommit.oid !== oid) continue;
        requireValue(typeof pr.title === 'string' && (pr.body === null || typeof pr.body === 'string') &&
          (pr.author === null || (typeof pr.author?.login === 'string' && pr.author.login &&
            typeof pr.author.__typename === 'string' && pr.author.__typename)) && completeConnection(pr.labels),
        `GitHub returned incomplete release metadata for pull request #${pr.number}.`);
        pulls.set(pr.number, pr);
      }
    }
  }
  return [...pulls.values()];
}

function renderNotes({ base, repo, tag, sha, candidateTag, run, attempt, digest, previousTag, milestone, issues, pulls, config }) {
  const { categories, exclude } = config;
  const buckets = new Map(headings.map(heading => [heading, []]));
  const description = withoutComments(milestone.description);
  const goal = description.match(/^\s*(?:[-*]\s+)?(?:\*\*)?Goal(?:\*\*)?:(?:\*\*)?[^\S\r\n]*(.+)$/im)?.[1];
  const highlight = markdownText(goal ?? description.trim().split(/\r?\n\s*\r?\n/, 1)[0]);
  requireValue(highlight, 'The release milestone must have a goal or description.');

  const closedIssues = new Map();
  for (const issue of issues) {
    requireValue(isNumber(issue?.number) && issue.state === 'closed', 'GitHub returned an invalid closed milestone item.');
    if (!Object.hasOwn(issue, 'pull_request')) closedIssues.set(issue.number, labelNames(issue.labels));
  }
  const sortedIssues = [...closedIssues.keys()].sort((left, right) => left - right);

  pulls.sort((left, right) => left.number - right.number);
  for (const pr of pulls) {
    const labels = labelNames(pr.labels.nodes);
    if (isExcludedAuthor(pr.author, exclude.authors) || labels.some(label => exclude.labels.includes(label))) continue;
    const prose = pullRequestProse(pr.body ?? '');
    const line = changelog(prose);
    if (!line) continue;

    const linkedIssues = linkedIssueNumbers(prose, repo).filter(number => closedIssues.has(number));
    const categoryLabels = [...labels, ...linkedIssues.flatMap(number => closedIssues.get(number))];
    if (/^(?:fix(?:es|ed)?|prevent(?:s|ed)?|repair(?:s|ed)?|correct(?:s|ed)?|resolve[sd]?)\b/i.test(line) ||
        /^(?:fix|revert)\b/i.test(pr.title)) categoryLabels.push('fix');
    const category = categories.find(({ labels: qualifiers }) => qualifiers.some(
      label => label === '*' || categoryLabels.includes(label),
    ));
    const refs = [`[#${pr.number}](${base}/pull/${pr.number})`,
      ...linkedIssues.map(number => `[#${number}](${base}/issues/${number})`)];
    buckets.get(category.title).push(`- ${markdownText(line)} (${refs.join(', ')})`);
  }

  const notable = ['Security', 'Breaking & Upgrade Notes', 'Added', 'Fixed']
    .flatMap(heading => buckets.get(heading)).slice(0, 3);
  const sections = [`## Highlights\n\n${highlight}` + (notable.length ? `\n\n${notable.join('\n')}` : '')];
  for (const [heading, entries] of buckets) {
    if (entries.length) sections.push(`## ${heading}\n\n${entries.join('\n')}`);
  }
  const issueLinks = sortedIssues.map(number => `[#${number}](${base}/issues/${number})`);
  sections.push([
    '## Milestone & Full Diff',
    '',
    `- Milestone: [${tag}](${base}/milestone/${milestone.number})`,
    issueLinks.length ? `- Closed issues (${issueLinks.length}): ${issueLinks.join(', ')}` : '- Closed issues: 0',
    previousTag
      ? `- Full Diff: [${previousTag}...${tag}](${base}/compare/${previousTag}...${tag})`
      : `- Commit history: [${tag}](${base}/commits/${tag})`,
  ].join('\n'));
  sections.push('## Staging archive\n\n' +
    `Staging-qualified Landing archive from ${candidateTag} (${sha}), staging run ${run} attempt ${attempt}, ` +
    `SHA-256 ${digest}. The archive contains staging settings.`);
  return sections.join('\n\n') + '\n';
}

function command(program, args, context) {
  const result = spawnSync(program, args, { encoding: 'utf8', timeout: 120_000, maxBuffer: 32 * 1024 * 1024 });
  // External output can contain untrusted data or request details. Only report the operation and status.
  if (result.error || result.status !== 0) {
    throw new Error(`${context} failed (${result.error?.code ?? result.signal ?? result.status}).`);
  }
  return result.stdout;
}

function createNotes(env, execute = command) {
  const {
    GITHUB_REPOSITORY: repo, GITHUB_SERVER_URL: server, GH_TOKEN: token, RELEASE_TAG: tag, RELEASE_SHA: sha,
    CANDIDATE_TAG: candidateTag, STAGING_RUN: run, STAGING_ATTEMPT: attempt, LANDING_DIGEST: digest,
  } = env;
  const remote = server && new URL(server);
  requireValue(repository.test(repo) && remote?.protocol === 'https:' && remote.origin === server && token,
    'GitHub repository, HTTPS server URL and token are required.');
  requireValue(version.test(tag) && commit.test(sha), 'A verified version tag and commit SHA are required.');
  requireValue(typeof candidateTag === 'string' && candidateTag.startsWith(tag + '-rc.') &&
    /^[1-9]\d*$/.test(candidateTag.slice(tag.length + 4)) && /^[1-9]\d*$/.test(run) &&
    /^[1-9]\d*$/.test(attempt) && /^[a-f0-9]{64}$/.test(digest), 'The verified staging archive receipt is invalid.');

  const config = readReleaseConfig();
  const { previousTag, releaseCommits } = gitReleaseScope(sha, tag, (...args) => execute('git', args, 'Reading release tag history'));
  const api = (...args) => {
    const output = execute('gh', ['api', '--hostname', remote.hostname, ...args], 'Reading release metadata from GitHub');
    try {
      return JSON.parse(output);
    } catch {
      throw new Error('GitHub returned malformed release metadata.');
    }
  };
  const collection = (endpoint, context) => {
    const pages = api('--paginate', '--slurp', endpoint);
    requireValue(Array.isArray(pages) && pages.length > 0 && pages.every(Array.isArray),
      `GitHub returned invalid ${context} pages.`);
    return pages.flat();
  };
  const milestones = collection(`repos/${repo}/milestones?state=all&per_page=100`, 'milestone');
  const matches = milestones.filter(item => item?.title === tag);
  requireValue(matches.length === 1 && isNumber(matches[0].number) && typeof matches[0].description === 'string',
    'A unique milestone matching the release tag with a description is required.');
  const [milestone] = matches;
  const issues = collection(`repos/${repo}/issues?milestone=${milestone.number}&state=closed&per_page=100`, 'closed issue');
  const pulls = readReleasePulls(repo, releaseCommits, (...args) => api('graphql', ...args));
  return renderNotes({ base: `${remote.origin}/${repo}`, repo, tag, sha, candidateTag, run, attempt, digest,
    previousTag, milestone, issues, pulls, config });
}

if (require.main === module) {
  try {
    process.stdout.write(createNotes(process.env));
  } catch (error) {
    console.error(`Release notes: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { createNotes };
