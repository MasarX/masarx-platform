'use strict';

const { execFileSync } = require('node:child_process');

function jobWeights(jobs, event, readWorkflow, count, callInputs = null) {
  const weights = {};
  for (const [id, job] of Object.entries(jobs)) {
    const condition = String(job.if ?? '').trim().replace(/^\$\{\{|\}\}$/g, '').trim();
    // Count branch-dependent jobs conservatively. Only a top-level event guard can exclude a job.
    const eventGuard = /^github\.event_name (==|!=) '([a-z_]+)'(?: && (?:(?:[^|()]|\(\))+|\([^()]+\)))?$/.exec(condition);
    if (eventGuard && (eventGuard[1] === '==' ? eventGuard[2] !== event : eventGuard[2] === event)) continue;
    // A reusable call inherits the event but can only read its declared inputs.
    const inputGuard = /^github\.event_name == '[a-z_]+' && inputs\.([a-z_]+)(?: == '[a-z_-]+')?$/.exec(condition);
    if (inputGuard && callInputs && !Object.hasOwn(callInputs, inputGuard[1])) continue;

    const matrix = job.strategy?.matrix;
    let legs = 1;
    if (matrix !== undefined) {
      const axes = Object.entries(matrix ?? {});
      if (!axes.length || axes.some(([axis, values]) =>
        axis === 'include' || axis === 'exclude' || !Array.isArray(values) || !values.length)) {
        throw new Error(`Cannot count hosted CI matrix for ${id}: expected static axes`);
      }
      legs = axes.reduce((product, [, values]) => product * values.length, 1);
    }

    if (job.uses && !/^\.\/\.github\/workflows\/[\w.-]+\.ya?ml$/.test(job.uses)) {
      throw new Error(`Cannot count hosted CI jobs for ${id}: expected a local reusable workflow`);
    }
    const called = job.uses ? readWorkflow(job.uses) : null;
    weights[id] = legs * (called
      ? count(called.jobs, event, readWorkflow, called.on.workflow_call?.inputs ?? {})
      : 1);
  }
  return weights;
}

function countHostedJobs(jobs, event, readWorkflow, callInputs = null) {
  const weights = jobWeights(jobs, event, readWorkflow, countHostedJobs, callInputs);
  return Object.values(weights).reduce((total, weight) => total + weight, 0);
}

function loadHostedWorkflows(root) {
  const workflows = JSON.parse(execFileSync('ruby', ['-rjson', '-ryaml', '-e', `
    workflows = Dir.glob(".github/workflows/*.{yml,yaml}").to_h do |file|
      parsed = YAML.safe_load(File.read(file), aliases: true)
      ["./#{file}", { on: parsed.fetch("on"), jobs: parsed.fetch("jobs") }]
    end
    print JSON.generate(workflows)
  `], { cwd: root, encoding: 'utf8', timeout: 5000 }));
  if (!Object.keys(workflows).length) throw new Error('No workflow definitions found');
  return workflows;
}

function workflowAt(workflows, file) {
  const workflow = workflows[file];
  if (!workflow) throw new Error(`Cannot find workflow ${file}`);
  return workflow;
}

function workflowEvents(on) {
  return typeof on === 'string' ? [on] : Array.isArray(on) ? on : Object.keys(on);
}

module.exports = {
  countHostedJobs, loadHostedWorkflows, workflowAt, workflowEvents,
};
