const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { checkWorkflowFile } = require('../../../scripts/ops/ci/lint-action-pins');

test('workflow lint rejects third-party actions even when pinned', () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'action-pins-'));
  try {
    const file = path.join(fixture, 'workflow.yml');
    const sha = 'a'.repeat(40);
    fs.writeFileSync(file, JSON.stringify({ jobs: { test: { steps: [
      { uses: `actions/checkout@${sha}` },
      { uses: `github/codeql-action/init@${sha}` },
      { uses: `third-party/emulator@${sha}` },
    ] } } }));

    expect(checkWorkflowFile(file)).toEqual([
      `${file}: jobs.test.steps[2] requires a GitHub-owned or repository-local action`,
    ]);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('workflow lint allows pinned shared OpsTechs3-Platform/ci-workflows reusable calls only at job level', () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'action-pins-shared-'));
  try {
    const file = path.join(fixture, 'workflow.yml');
    const sha = '0c415b795f020aa7d1a088e6be3324c66766b3fb';
    fs.writeFileSync(file, JSON.stringify({
      jobs: {
        allowed: { uses: `OpsTechs3-Platform/ci-workflows/.github/workflows/pr-hygiene.yml@${sha}` },
        allowedReport: { uses: `OpsTechs3-Platform/ci-workflows/.github/workflows/pr-hygiene-report.yml@${sha}` },
        unpinned: { uses: 'OpsTechs3-Platform/ci-workflows/.github/workflows/pr-hygiene.yml@main' },
        foreign: { uses: `other-org/ci-workflows/.github/workflows/pr-hygiene.yml@${sha}` },
        stepUse: { steps: [{ uses: `OpsTechs3-Platform/ci-workflows/.github/workflows/pr-hygiene.yml@${sha}` }] },
      },
    }));

    expect(checkWorkflowFile(file)).toEqual([
      `${file}: jobs.unpinned requires a full action commit SHA`,
      `${file}: jobs.foreign requires a GitHub-owned or repository-local action`,
      `${file}: jobs.stepUse.steps[0] requires a GitHub-owned or repository-local action`,
    ]);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});
