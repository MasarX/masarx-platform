'use strict';

const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { isDeepStrictEqual } = require('node:util');

function readWorkflowYaml(file) {
  return require('yaml').parse(readFileSync(file, 'utf8'));
}

function matrixLegs(matrix, job) {
  if (matrix === undefined) return 1;
  function unbounded() {
    throw new Error('Cannot count hosted CI matrix for ' + job + ': expected a bounded static matrix');
  }
  if (!matrix || typeof matrix !== 'object' || Array.isArray(matrix)) unbounded();
  if (JSON.stringify(matrix).includes('${{')) unbounded();

  const { include = [], exclude = [], ...axes } = matrix;
  const dimensions = Object.entries(axes);
  if (dimensions.some(([, values]) => !Array.isArray(values) || !values.length) ||
      [include, exclude].some(rows => !Array.isArray(rows) ||
        rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) ||
      (!dimensions.length && !include.length)) unbounded();

  const product = dimensions.reduce((size, [, values]) => size * values.length, 1);
  if (!include.length && !exclude.length) return product;
  if (!dimensions.length) return include.length;
  // GitHub permits at most 256 jobs from a matrix. Avoid materializing a larger product.
  if (product > 256) return 256;

  const combinations = dimensions.reduce((rows, [key, values]) =>
    rows.flatMap(row => values.map(value => ({ ...row, [key]: value }))), [{}]);
  const matches = (combination, rule) => Object.entries(rule)
    .every(([key, value]) => isDeepStrictEqual(combination[key], value));
  const retained = combinations.filter(combination => !exclude.some(rule => matches(combination, rule)));
  const extra = include.filter(row =>
    !retained.some(combination => Object.entries(row).every(([key, value]) =>
      !Object.hasOwn(combination, key) || isDeepStrictEqual(combination[key], value))));
  return retained.length + extra.length;
}

function jobWeights(jobs, event, readWorkflow, count, callInputs, ancestry) {
  const weights = {};
  for (const [id, job] of Object.entries(jobs)) {
    const location = ancestry.length ? ancestry.at(-1) + ' job ' + id : id;
    const legs = matrixLegs(job.strategy?.matrix, location);
    const condition = String(job.if ?? '').trim().replace(/^\$\{\{|\}\}$/g, '').trim();
    // A reusable call inherits the event but can only read its declared inputs.
    const eventGuard = /^github\.event_name (==|!=) '([a-z_]+)'(?: && inputs\.([a-z_]+)(?: == '[a-z_-]+')?)?$/i.exec(condition);
    if (eventGuard) {
      const [, op, name, input] = eventGuard;
      if ((name.toLowerCase() === event.toLowerCase()) !== (op === '==')) continue;
      if (input && callInputs && !Object.keys(callInputs).some(key => key.toLowerCase() === input.toLowerCase())) continue;
    }

    if (!job.uses) {
      // Every runner job counts toward the hosted capacity bound.
      weights[id] = legs;
      continue;
    }
    if (!/^\.\/\.github\/workflows\/[\w.-]+\.ya?ml$/.test(job.uses) || ancestry.includes(job.uses)) {
      throw new Error('Cannot count hosted CI jobs for ' + location + ': expected a local, non-recursive reusable workflow');
    }
    const called = readWorkflow(job.uses);
    weights[id] = legs * count(called.jobs, event, readWorkflow,
      called.on.workflow_call?.inputs ?? {}, [...ancestry, job.uses]);
  }
  return weights;
}

function countHostedJobs(jobs, event, readWorkflow, callInputs = null, ancestry = []) {
  const weights = jobWeights(jobs, event, readWorkflow, countHostedJobs, callInputs, ancestry);
  return Object.values(weights).reduce((total, weight) => total + weight, 0);
}

function peakHostedJobs(jobs, event, readWorkflow, callInputs = null, ancestry = [], excluded = []) {
  const weights = jobWeights(jobs, event, readWorkflow, peakHostedJobs, callInputs, ancestry);
  const ancestors = new Map();
  function dependsOn(id) {
    if (!ancestors.has(id)) {
      const needs = [].concat(jobs[id].needs ?? []);
      ancestors.set(id, new Set(needs.flatMap(need => [need, ...dependsOn(need)])));
    }
    return ancestors.get(id);
  }

  // Jobs can share a runner wave only when neither depends on the other.
  function peak(ids) {
    if (!ids.length) return 0;
    const [first, ...rest] = ids;
    const independent = rest.filter(id => !dependsOn(id).has(first) && !dependsOn(first).has(id));
    return Math.max(peak(rest), weights[first] + peak(independent));
  }

  return peak(Object.keys(weights).filter(id => !excluded.includes(id)));
}

// Keep the same YAML parser for CI checks and workstation admission.
function loadHostedWorkflows(root, sha) {
  const input = sha ? execFileSync('git', ['archive', '--format=tar', sha, '.github/workflows'], {
    cwd: root, timeout: 5000,
  }) : undefined;
  const workflows = JSON.parse(execFileSync('ruby', [
    '-rjson', '-ryaml', '-rstringio', '-rrubygems/package', '-e', `
      def workflow(file, text)
        parsed = YAML.safe_load(text, aliases: true)
        ["./#{file}", { name: parsed["name"], on: parsed.fetch("on"), jobs: parsed.fetch("jobs") }]
      end

      if ARGV.empty?
        entries = Dir.glob(".github/workflows/*.{yml,yaml}").map { |file| workflow(file, File.read(file)) }
      else
        entries = []
        Gem::Package::TarReader.new(StringIO.new(STDIN.binmode.read)).each do |entry|
          if entry.file? && entry.full_name.match?(/\\A\\.github\\/workflows\\/[^\\/]+\\.ya?ml\\z/)
            entries << workflow(entry.full_name, entry.read)
          end
        end
      end
      print JSON.generate(entries.to_h)
    `, ...(sha ? [sha] : []),
  ], { cwd: root, input, encoding: 'utf8', timeout: 5000 }));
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

function workflowName(file, workflow) {
  return (workflow.name ?? file.replace(/^\.\//, '')).toLowerCase();
}

function workflowRunNames(workflow) {
  const names = workflow.on.workflow_run?.workflows;
  return names == null ? undefined : [names].flat().map(name => name.toLowerCase());
}

const workflowPath = name => `./.github/workflows/${name}.yml`;
const mainPushWorkflows = {
  [workflowPath('deploy')]: ['console-v2-stg', 'landing-stg'],
  [workflowPath('codeql')]: [],
  [workflowPath('warm-ci-npm-cache')]: [],
};
const deployFailureWorkflow = workflowPath('dev-deploy-bug');
const mainCiWorkflow = workflowPath('public-ci');

function hostedAdmissionPlan(workflows, reserveWorkflows, event, file) {
  function width(source, path, sourceEvent, excluded) {
    return peakHostedJobs(workflowAt(source, path).jobs, sourceEvent,
      called => workflowAt(source, called), null, [path], excluded);
  }

  const reserve = Object.fromEntries(Object.entries(mainPushWorkflows).map(([path, excluded]) => [
    path, width(reserveWorkflows, path, 'push', excluded),
  ]));
  reserve[deployFailureWorkflow] = width(reserveWorkflows, deployFailureWorkflow, 'workflow_run');
  const mergeGroup = { workflow: mainCiWorkflow, perBuild: width(reserveWorkflows, mainCiWorkflow, 'merge_group') };

  const paths = file ? [`./.github/workflows/${file}`] : Object.keys(workflows);
  const selected = paths.map(path => [path, workflowAt(workflows, path)])
    .filter(([, workflow]) => workflowEvents(workflow.on).includes(event));
  if (!selected.length) throw new Error('No workflow matches the requested event');

  const downstreamNames = new Set(selected.map(([file, workflow]) => workflowName(file, workflow)));
  const downstream = Object.entries(workflows).filter(([, workflow]) =>
    workflowRunNames(workflow)?.some(name => downstreamNames.has(name))
      && Object.values(workflow.jobs).some(job => {
        const sourceEvent = /^github\.event\.workflow_run\.event == '([a-z_]+)' &&/.exec(String(job.if ?? '').trim());
        return !sourceEvent || sourceEvent[1] === event;
      }));
  const planned = selected.reduce((total, [path]) => total + width(workflows, path, event), 0)
    + downstream.reduce((total, [path]) => total + width(workflows, path, 'workflow_run'), 0);
  return { planned, reserve, mergeGroup, downstream: downstream.map(([path]) => path) };
}

if (require.main === module) {
  const [sha, reserveSha, event, file] = process.argv.slice(2);
  if (![sha, reserveSha].every(value => /^[a-f0-9]{40}$/.test(value ?? '')) ||
      (file && !/^[\w.-]+\.ya?ml$/.test(file))) {
    throw new Error('Expected candidate SHA, default-branch SHA, event and optional workflow filename');
  }
  const workflows = loadHostedWorkflows(process.cwd(), sha);
  const reserveRoot = process.env.HOSTED_RUNNER_RESERVE_SOURCE_DIR || process.cwd();
  const reserve = sha === reserveSha && reserveRoot === process.cwd()
    ? workflows : loadHostedWorkflows(reserveRoot, reserveSha);
  console.log(JSON.stringify(hostedAdmissionPlan(workflows, reserve, event, file)));
}

module.exports = {
  countHostedJobs, hostedAdmissionPlan, loadHostedWorkflows, matrixLegs, readWorkflowYaml, workflowAt, workflowEvents,
  workflowName, workflowRunNames,
};
