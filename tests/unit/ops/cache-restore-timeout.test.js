const fs = require('node:fs');
const path = require('node:path');
const yaml = require('yaml');

// The pinned cache toolkit clears its segment timer only when a download resolves. After a refused
// restore (for example "Egress is over the account limit"), the timer holds the step open for its
// 10-minute default, so every cache download must bound it (#1672).
const root = path.resolve(__dirname, '../../..');
const timeoutMins = '1';
const readYaml = file => yaml.parse(fs.readFileSync(path.join(root, file), 'utf8'));
const downloadsCache = step => /^actions\/cache(\/restore)?@/.test(step.uses || '')
  || /^github\/codeql-action\/init@/.test(step.uses || '')
  || (/^actions\/setup-node@/.test(step.uses || '') && Boolean(step.with?.cache));

function cacheSteps() {
  const found = [];
  const workflows = fs.readdirSync(path.join(root, '.github/workflows')).filter(name => /\.ya?ml$/.test(name));
  for (const name of workflows) {
    const file = `.github/workflows/${name}`;
    const workflow = readYaml(file);
    for (const [jobId, job] of Object.entries(workflow.jobs || {})) {
      for (const step of job.steps || []) {
        if (downloadsCache(step)) found.push([`${file} ${jobId} ${step.name || step.uses}`, { ...workflow.env, ...job.env, ...step.env }]);
      }
    }
  }
  for (const name of fs.readdirSync(path.join(root, '.github/actions'))) {
    const file = `.github/actions/${name}/action.yml`;
    if (!fs.existsSync(path.join(root, file))) continue;
    for (const step of readYaml(file).runs?.steps || []) {
      if (downloadsCache(step)) found.push([`${file} ${step.name || step.uses}`, { ...step.env }]);
    }
  }
  return found;
}

test('every cache download bounds the segment timer that outlives a refused restore', () => {
  const steps = cacheSteps();
  expect(steps.length).toBeGreaterThanOrEqual(15);
  expect(steps.filter(([, env]) => env.SEGMENT_DOWNLOAD_TIMEOUT_MINS !== timeoutMins).map(([where]) => where)).toEqual([]);
});
