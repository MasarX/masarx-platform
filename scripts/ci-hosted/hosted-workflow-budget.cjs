'use strict';

const { execFileSync } = require('node:child_process');

function matrixAxisValues(axis, event) {
  if (typeof axis !== 'string') return axis;
  const choice = /^\$\{\{ fromJSON\(github\.event_name == '([a-z_]+)' && '(\[[^']*\])' \|\| '(\[[^']*\])'\) \}\}$/.exec(axis);
  if (!choice) return undefined;
  const [, matchingEvent, matching, defaultValues] = choice;
  return JSON.parse(event === matchingEvent ? matching : defaultValues);
}

function matrixAxisWidth(matrix, id, event) {
  const axes = Object.entries(matrix ?? {})
    .filter(([axis]) => axis !== 'include' && axis !== 'exclude')
    .map(([, values]) => matrixAxisValues(values, event));
  if (!axes.length || axes.some(values => !Array.isArray(values) || !values.length)) {
    throw new Error(`Cannot count hosted CI matrix for ${id}: expected literal or event-selected axes`);
  }
  return axes.reduce((product, values) => product * values.length, 1);
}

const conditionText = condition => String(condition ?? '').trim().replace(/^\$\{\{|\}\}$/g, '').trim();
const conjunctionTail = String.raw`(?: && (?:[^|()]|\([^()]*\))+)?$`;
const leadingEvent = new RegExp(String.raw`^github\.event_name (==|!=) '([a-z_]+)'` + conjunctionTail);
const leadingBooleanInput = new RegExp(String.raw`^github\.event_name [!=]= '[a-z_]+' && (!?)inputs\.([a-z_]+)` + conjunctionTail);
const booleanInput = condition => leadingBooleanInput.exec(conditionText(condition));

function maxDispatchCases(jobs, event, callInputs, measure) {
  if (event !== 'workflow_dispatch' || callInputs) return measure({});
  // Positive-only guards can all run together. A negative guard needs both possible values counted.
  const toggles = new Set(Object.values(jobs).map(job => booleanInput(job.if)).filter(guard => guard?.[1])
    .map(guard => guard[2]));
  let cases = [{}];
  for (const name of toggles) cases = cases.flatMap(inputs => [
    { ...inputs, [name]: false }, { ...inputs, [name]: true },
  ]);
  return Math.max(...cases.map(measure));
}

const SHARED_REUSABLE_WORKFLOW = /^OpsTechs3-Platform\/ci-workflows\/\.github\/workflows\/([\w.-]+\.ya?ml)@[0-9a-f]{40}$/;
const SHARED_REUSABLE_WEIGHTS = {
  'label-sync.yml': { schedule: 1, workflow_dispatch: 1 },
  'pr-hygiene-report.yml': { pull_request: 1, pull_request_target: 1 },
  'pr-hygiene.yml': { pull_request: 1, pull_request_target: 1, push: 1, schedule: 1 },
};

function calledMaxParallel(strategy, callInputs) {
  const limit = strategy?.['max-parallel'];
  if (typeof limit === 'number' && Number.isInteger(limit) && limit > 0) return limit;
  if (typeof limit !== 'string' || !callInputs) return null;
  const match = /^\$\{\{ \(github\.event_name == '[a-z_]+' \|\| github\.workflow != '[^']+'\) && (\d+) \|\| (\d+) \}\}$/.exec(limit.trim());
  return match ? Number(match[1]) : null;
}

function jobWeights(jobs, event, readWorkflow, count, callInputs, dispatchInputs) {
  const weights = {};
  for (const [id, job] of Object.entries(jobs)) {
    const condition = conditionText(job.if);
    // Count branch-dependent jobs conservatively. Only a top-level event guard can exclude a job.
    const eventGuard = leadingEvent.exec(condition);
    if (eventGuard && (eventGuard[1] === '==' ? eventGuard[2] !== event : eventGuard[2] === event)) continue;
    const guard = booleanInput(condition);
    if (guard) {
      const [, negated, name] = guard;
      const absent = callInputs ? !Object.hasOwn(callInputs, name) : event !== 'workflow_dispatch';
      const value = absent ? false : dispatchInputs[name];
      if (value === Boolean(negated)) continue;
    }
    // A reusable call inherits the event but can only read its declared inputs.
    const inputGuard = /^github\.event_name == '[a-z_]+' && inputs\.([a-z_]+)(?: == '[a-z_-]+')?$/.exec(condition);
    if (inputGuard && callInputs && !Object.hasOwn(callInputs, inputGuard[1])) continue;

    const matrix = job.strategy?.matrix;
    // Exclusions can only lower the width. Inclusions can add jobs beyond the static axes.
    if (Object.hasOwn(matrix ?? {}, 'include')) {
      throw new Error(`Cannot count hosted CI matrix for ${id}: include can add jobs`);
    }
    const maxParallel = count === peakHostedJobs ? calledMaxParallel(job.strategy, callInputs) : null;
    const legs = matrix === undefined ? 1 : Math.min(matrixAxisWidth(matrix, id, event), maxParallel ?? Infinity);

    if (job.uses) {
      const sharedMatch = SHARED_REUSABLE_WORKFLOW.exec(job.uses);
      if (sharedMatch) {
        const shared = SHARED_REUSABLE_WEIGHTS[sharedMatch[1]];
        if (!shared) {
          throw new Error(`Cannot count hosted CI jobs for ${id}: unrecognized shared reusable workflow`);
        }
        const sharedWeight = shared[event] ?? 0;
        if (!sharedWeight) continue;
        weights[id] = legs * sharedWeight;
        continue;
      }
      if (!/^\.\/\.github\/workflows\/[\w.-]+\.ya?ml$/.test(job.uses)) {
        throw new Error(`Cannot count hosted CI jobs for ${id}: expected a local reusable workflow`);
      }
    }
    const called = job.uses ? readWorkflow(job.uses) : null;
    weights[id] = legs * (called
      ? count(called.jobs, event, readWorkflow, called.on.workflow_call?.inputs ?? {})
      : 1);
  }
  return weights;
}

function countHostedJobs(jobs, event, readWorkflow, callInputs = null) {
  return maxDispatchCases(jobs, event, callInputs, inputs => Object.values(
    jobWeights(jobs, event, readWorkflow, countHostedJobs, callInputs, inputs),
  ).reduce((total, weight) => total + weight, 0));
}

function peakHostedJobs(jobs, event, readWorkflow, callInputs = null, excluded = []) {
  const ancestors = new Map();
  function dependsOn(id) {
    if (!ancestors.has(id)) {
      const needs = [].concat(jobs[id].needs ?? []);
      ancestors.set(id, new Set(needs.flatMap(need => [need, ...dependsOn(need)])));
    }
    return ancestors.get(id);
  }

  // Jobs can share a runner wave only when neither depends on the other.
  function peak(ids, weights) {
    if (!ids.length) return 0;
    const [first, ...rest] = ids;
    const independent = rest.filter(id => !dependsOn(id).has(first) && !dependsOn(first).has(id));
    return Math.max(peak(rest, weights), weights[first] + peak(independent, weights));
  }

  return maxDispatchCases(jobs, event, callInputs, inputs => {
    const weights = jobWeights(jobs, event, readWorkflow, peakHostedJobs, callInputs, inputs);
    return peak(Object.keys(weights).filter(id => !excluded.includes(id)), weights);
  });
}

function loadWithPython(options) {
  const args = ['-I', '-c', String.raw`
import glob
import json
from pathlib import Path
import re
import sys
import tarfile

import yaml


class WorkflowLoader(yaml.SafeLoader):
    # GitHub Actions uses on as a string key. Keep only true/false as booleans.
    yaml_implicit_resolvers = {
        first: [(tag, pattern) for tag, pattern in resolvers if tag != "tag:yaml.org,2002:bool"]
        for first, resolvers in yaml.SafeLoader.yaml_implicit_resolvers.items()
    }


WorkflowLoader.add_implicit_resolver(
    "tag:yaml.org,2002:bool", re.compile(r"^(?:true|false)$", re.IGNORECASE), "tTfF"
)
WorkflowLoader.add_constructor(
    "tag:yaml.org,2002:timestamp", lambda loader, node: loader.construct_yaml_timestamp(node).isoformat()
)


def workflow(file, source):
    parsed = yaml.load(source, Loader=WorkflowLoader)
    return "./" + file, {"name": parsed.get("name"), "on": parsed["on"], "jobs": parsed["jobs"]}


def disk_workflows():
    for extension in ("yml", "yaml"):
        for file in sorted(map(Path, glob.glob(f".github/workflows/*.{extension}"))):
            yield workflow(file.as_posix(), file.read_bytes())


def archived_workflows():
    with tarfile.open(fileobj=sys.stdin.buffer, mode="r|") as archive:
        for member in archive:
            if member.isfile() and re.fullmatch(r"\.github/workflows/[^/]+\.ya?ml", member.name):
                yield workflow(member.name, archive.extractfile(member).read())


json.dump(dict(archived_workflows() if len(sys.argv) > 1 else disk_workflows()), sys.stdout, allow_nan=False)
`, ...(options.input === undefined ? [] : ['archive'])];
  try {
    return execFileSync('python3', args, options);
  } catch (error) {
    if (process.platform !== 'win32' || error.code !== 'ENOENT') throw error;
    return execFileSync('python', args, options);
  }
}

function loadHostedWorkflows(root, sha) {
  const input = sha ? execFileSync('git', ['archive', '--format=tar', sha, '.github/workflows'], {
    cwd: root, timeout: 5000,
  }) : undefined;
  const options = { cwd: root, input, encoding: 'utf8', timeout: 5000 };
  const rubyArgs = [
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
  ];
  let output;
  try {
    output = execFileSync('ruby', rubyArgs, options);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    output = loadWithPython(options);
  }
  const workflows = JSON.parse(output);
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

function matchesAdmissionEvent(workflow, event) {
  if (!workflowEvents(workflow.on).includes(event)) return false;
  const types = workflow.on.merge_group?.types;
  return event !== 'merge_group' || !types || types.includes('checks_requested');
}

function workflowRunFollows(workflow, sourceNames, event) {
  return workflow.on.workflow_run?.workflows?.some(name => sourceNames.has(name))
    && Object.values(workflow.jobs).some(job => {
      const condition = conditionText(job.if);
      const single = /^github\.event\.workflow_run\.event == '([a-z_]+)' &&/.exec(condition);
      if (single) return single[1] === event;
      const list = /^contains\(fromJSON\('([^']+)'\), github\.event\.workflow_run\.event\) &&/.exec(condition);
      return !list || JSON.parse(list[1]).includes(event);
    });
}

const workflowPath = name => `./.github/workflows/${name}.yml`;
const buildWorkflow = workflowPath('public-ci');
const mainPushWorkflows = {
  [workflowPath('deploy')]: ['console-v2-stg', 'landing-stg'],
  [workflowPath('codeql')]: [],
  [workflowPath('warm-ci-npm-cache')]: [],
  [workflowPath('main-fast-guard')]: [],
  [workflowPath('privacy-on-push')]: [],
};
const deployFailureWorkflow = workflowPath('dev-deploy-bug');
const devImagePublisher = workflowPath('dev-container-images');
const prHygieneWorkflow = workflowPath('pr-hygiene');

function hostedAdmissionPlan(workflows, reserveWorkflows, event, file) {
  function width(source, path, sourceEvent, excluded) {
    return peakHostedJobs(workflowAt(source, path).jobs, sourceEvent,
      called => workflowAt(source, called), null, excluded);
  }

  const reserve = Object.fromEntries(Object.entries(mainPushWorkflows)
    .filter(([path]) => matchesAdmissionEvent(workflowAt(reserveWorkflows, path), 'push'))
    .map(([path, excluded]) => [path, width(reserveWorkflows, path, 'push', excluded)]));
  // PR admission can read a main revision that predates the publisher or PR hygiene workflow.
  if (Object.hasOwn(reserveWorkflows, devImagePublisher)) {
    reserve[devImagePublisher] = width(reserveWorkflows, devImagePublisher, 'push');
  }
  if (Object.hasOwn(reserveWorkflows, prHygieneWorkflow)
      && matchesAdmissionEvent(workflowAt(reserveWorkflows, prHygieneWorkflow), 'push')) {
    reserve[prHygieneWorkflow] = width(reserveWorkflows, prHygieneWorkflow, 'push');
  }
  const legacyDeploy = workflowPath('deploy');
  if (Object.hasOwn(reserve, legacyDeploy)
      && workflowRunFollows(workflowAt(reserveWorkflows, deployFailureWorkflow),
        new Set([workflowAt(reserveWorkflows, legacyDeploy).name]), 'push')) {
    reserve[deployFailureWorkflow] = width(reserveWorkflows, deployFailureWorkflow, 'workflow_run');
  }
  const mergeGroupWorkflows = Object.fromEntries(Object.entries(reserveWorkflows)
    .filter(([, workflow]) => matchesAdmissionEvent(workflow, 'merge_group'))
    .map(([path]) => [path, width(reserveWorkflows, path, 'merge_group')]));
  const mergeGroupWidths = Object.values(mergeGroupWorkflows);
  if (!Object.hasOwn(mergeGroupWorkflows, buildWorkflow)) {
    throw new Error('The queue build workflow must match the merge_group event');
  }
  const mergeGroup = {
    buildWorkflow,
    workflows: mergeGroupWorkflows,
    perBuild: mergeGroupWidths.reduce((total, jobs) => total + jobs, 0),
  };

  const paths = file ? [`./.github/workflows/${file}`] : Object.keys(workflows);
  const selected = paths.map(path => [path, workflowAt(workflows, path)])
    .filter(([, workflow]) => matchesAdmissionEvent(workflow, event));
  if (!selected.length) throw new Error('No workflow matches the requested event');

  const downstreamNames = new Set(selected.map(([, workflow]) => workflow.name));
  const downstream = Object.entries(workflows)
    .filter(([, workflow]) => workflowRunFollows(workflow, downstreamNames, event));
  const planned = selected.reduce((total, [path]) => total + width(workflows, path, event), 0)
    + downstream.reduce((total, [path]) => total + width(workflows, path, 'workflow_run'), 0);
  return { planned, reserve, mergeGroup, downstream: downstream.map(([path]) => path) };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const [sha, reserveSha, event, file] = args;
  if (args.length && (![sha, reserveSha].every(value => /^[a-f0-9]{40}$/.test(value ?? '')) ||
      !event || (file && !/^[\w.-]+\.ya?ml$/.test(file)))) {
    throw new Error('Expected candidate SHA, default-branch SHA, event and optional workflow filename');
  }
  const workflows = loadHostedWorkflows(process.cwd(), sha);
  const reserveRoot = process.env.HOSTED_RUNNER_RESERVE_SOURCE_DIR || process.cwd();
  const reserve = !sha || (sha === reserveSha && reserveRoot === process.cwd())
    ? workflows : loadHostedWorkflows(reserveRoot, reserveSha);
  console.log(JSON.stringify(hostedAdmissionPlan(workflows, reserve, event ?? 'pull_request', file)));
}

module.exports = {
  countHostedJobs, hostedAdmissionPlan, loadHostedWorkflows, matrixAxisWidth, peakHostedJobs, workflowAt, workflowEvents,
};
