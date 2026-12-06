const main = 'refs/heads/main';
const pageSize = 100;
const maxPages = 100;

async function countOpenAlerts(env, fetchRequest = fetch) {
  const { GITHUB_REF: ref, GITHUB_REPOSITORY: repo, GH_TOKEN: token } = env;
  const repository = repo?.match(/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/);
  if (ref !== main || !repo || repository?.[0] !== repo || ['.', '..'].includes(repo.split('/')[1])) {
    throw new Error('Code scanning requires a valid GitHub repository and refs/heads/main.');
  }
  if (!token || /[^\x21-\x7e]/.test(token)) throw new Error('Code scanning requires a GitHub token.');
  if (env.EXPECTED_SHA && (!/^[0-9a-f]{40}$/.test(env.GITHUB_SHA) || env.EXPECTED_SHA !== env.GITHUB_SHA)) {
    throw new Error('Expected SHA must match the tested main commit.');
  }

  const url = new URL(`https://api.github.com/repos/${repo}/code-scanning/alerts`);
  url.search = new URLSearchParams({ state: 'open', ref: main, per_page: pageSize });
  const counts = { critical: 0, high: 0, medium: 0, low: 0, warning: 0, note: 0 };

  for (let page = 1; page <= maxPages; page++) {
    url.searchParams.set('page', String(page));
    const response = await fetchRequest(url.href, {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    }).catch(() => { throw new Error('Could not connect to the GitHub code-scanning API.'); });
    if (!response.ok) throw new Error(`Code-scanning API returned HTTP ${response.status}.`);

    const alerts = await response.json().catch(() => { throw new Error('Code-scanning API returned invalid JSON.'); });
    if (!Array.isArray(alerts) || alerts.length > pageSize) {
      throw new Error('Code-scanning API returned an invalid alert list.');
    }
    for (const alert of alerts) {
      const security = alert?.rule?.security_severity_level;
      const severity = security ?? alert?.rule?.severity;
      const valid = security == null
        ? severity === 'warning' || severity === 'note'
        : typeof severity === 'string' && ['critical', 'high', 'medium', 'low'].includes(severity);
      if (alert?.state !== 'open' || !valid) throw new Error('Code-scanning API returned an unclassified open alert.');
      counts[severity]++;
    }
    if (alerts.length < pageSize) return counts;
  }
  throw new Error('Code-scanning API pagination limit exceeded.');
}

async function mainGate(env, fetchRequest) {
  const counts = await countOpenAlerts(env, fetchRequest);
  console.log('Open code-scanning alerts on main: ' + Object.entries(counts).map(([level, count]) => `${level}=${count}`).join(' '));
  if (counts.critical || counts.high) {
    throw new Error('Open critical or high code-scanning alerts block promotion.');
  }
}

if (require.main === module) {
  mainGate(process.env).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { countOpenAlerts, mainGate };
