const { spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const version = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const commit = /^[a-f0-9]{40}$/;
const repository = /^[a-z\d-]+\/(?!\.{1,2}$)[\w.-]+$/i;
const headings = ['Added', 'Fixed', 'Breaking & Upgrade Notes', 'Security'];
const mergedPulls = `
  query($owner: String!, $name: String!, $endCursor: String) {
    repository(owner: $owner, name: $name) {
      pullRequests(states: MERGED, first: 100, after: $endCursor, orderBy: {field: CREATED_AT, direction: ASC}) {
        pageInfo { hasNextPage endCursor }
        nodes {
          number title body author { login } mergeCommit { oid }
          labels(first: 100) { nodes { name } labelPage: pageInfo { hasNextPage } }
        }
      }
    }
  }
`;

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

function changelog(body) {
  const field = withoutComments(body)
    .replace(/^ {0,3}(`{3,}|~{3,})[^\r\n]*\r?\n[\s\S]*?(?:^ {0,3}\1[`~]*[ \t]*$|$(?![\s\S]))/gm, '')
    .match(/^[ \t]*(?:#{1,6}\s+)?(?:\*\*)?Changelog(?:\*\*)?:(?:\*\*)?[ \t]*(.*)/im);
  if (!field) return '';
  const nextLine = field.input.slice(field.index + field[0].length).trimStart().split(/\r?\n/, 1)[0];
  const value = field[1].trim() || (!/^(?:#|(?:\*\*)?(?:What|Why|Test|Changelog)\b)/i.test(nextLine) ? nextLine : '');
  const line = plainText(value.replace(/^[-*+]\s+/, ''));
  return /^(?:(?:none|n\/a|na|nil)(?:\s*[([:\-–—].*)?\.?|-)$/i.test(line) ? '' : line;
}

function labelNames(labels) {
  requireValue(Array.isArray(labels) && labels.every(label => typeof label?.name === 'string'),
    'GitHub returned invalid release labels.');
  return labels.map(label => label.name.toLowerCase());
}

function gitReleaseScope(sha, tag, git) {
  const history = git('rev-list', '--first-parent', sha).trim().split('\n');
  requireValue(history[0] === sha && history.every(oid => commit.test(oid)), 'Release history is invalid.');
  const tags = new Map();
  const rows = git('for-each-ref', '--sort=version:refname',
    '--format=%(refname:lstrip=2) %(objectname) %(*objectname)', 'refs/tags');
  for (const row of rows.trim().split('\n')) {
    const [name, object, peeled] = row.trim().split(' ');
    if (name === tag) break;
    if (version.test(name)) tags.set(peeled || object, name);
  }
  const previousIndex = history.findIndex(oid => tags.has(oid));
  return {
    previousTag: previousIndex === -1 ? null : tags.get(history[previousIndex]),
    releaseCommits: new Set(previousIndex === -1 ? history : history.slice(0, previousIndex)),
  };
}

function renderNotes({ base, tag, sha, candidateTag, run, attempt, digest, scope, milestone, issues, pulls, config }) {
  const { previousTag, releaseCommits } = scope;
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

  requireValue(pulls.every(pr => isNumber(pr?.number) && (pr.mergeCommit === null || commit.test(pr.mergeCommit?.oid))),
    'GitHub returned an invalid merged pull request.');
  const scopedPulls = pulls.filter(pr => releaseCommits.has(pr.mergeCommit?.oid)).sort((left, right) => left.number - right.number);
  for (const pr of new Map(scopedPulls.map(pr => [pr.number, pr])).values()) {
    requireValue(typeof pr.title === 'string' && (pr.body === null || typeof pr.body === 'string') &&
      pr.labels?.labelPage?.hasNextPage === false, `GitHub returned incomplete release metadata for pull request #${pr.number}.`);
    const labels = labelNames(pr.labels.nodes);
    const line = changelog(pr.body ?? '');
    if (!line || exclude.authors.includes(pr.author?.login?.toLowerCase()) ||
        labels.some(label => exclude.labels.includes(label))) continue;

    const linkedIssues = [...new Set([...withoutComments(pr.body).matchAll(
      /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)\b/gi,
    )].map(match => Number(match[1])).filter(number => closedIssues.has(number)))].sort((left, right) => left - right);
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

  // JSON syntax is valid YAML and lets both GitHub and Node read the same category configuration.
  const { changelog: config } = JSON.parse(readFileSync(path.resolve(__dirname, '../../.github/release.yml'), 'utf8'));
  const scope = gitReleaseScope(sha, tag, (...args) => execute('git', args, 'Reading release tag history'));
  const api = (endpoint, ...args) => {
    const output = execute('gh', ['api', '--hostname', remote.hostname, '--paginate', '--slurp', endpoint, ...args],
      'Reading release metadata from GitHub');
    try {
      return JSON.parse(output);
    } catch {
      throw new Error('GitHub returned malformed release metadata.');
    }
  };
  const collection = (pages, context) => {
    requireValue(Array.isArray(pages) && pages.length > 0 && pages.every(Array.isArray),
      `GitHub returned invalid ${context} pages.`);
    return pages.flat();
  };
  const milestones = collection(api(`repos/${repo}/milestones?state=all&per_page=100`), 'milestone');
  const matches = milestones.filter(item => item?.title === tag);
  requireValue(matches.length === 1 && isNumber(matches[0].number) && typeof matches[0].description === 'string',
    'A unique milestone matching the release tag with a description is required.');
  const [milestone] = matches;
  const issues = collection(api(`repos/${repo}/issues?milestone=${milestone.number}&state=closed&per_page=100`), 'closed issue');
  let pulls = [];
  if (scope.releaseCommits.size) {
    const [owner, name] = repo.split('/');
    const pages = api('graphql', '-f', `owner=${owner}`, '-f', `name=${name}`, '-f', `query=${mergedPulls}`);
    requireValue(Array.isArray(pages) && pages.length > 0 && pages.every((page, index) => {
      const connection = page?.data?.repository?.pullRequests;
      return !page?.errors && Array.isArray(connection?.nodes) &&
        connection.pageInfo?.hasNextPage === (index < pages.length - 1);
    }), 'GitHub returned incomplete merged pull request pages.');
    pulls = pages.flatMap(page => page.data.repository.pullRequests.nodes);
  }
  return renderNotes({ base: `${remote.origin}/${repo}`, tag, sha, candidateTag, run, attempt, digest,
    scope, milestone, issues, pulls, config });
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
