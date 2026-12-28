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

// Split on a top-level operator. Returns null when the text mixes operators at that level.
function topLevelTerms(text, operator) {
  const terms = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === "'") quoted = !quoted;
    if (quoted) continue;
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (depth) continue;
    if (text.startsWith(` ${operator} `, index)) {
      terms.push(text.slice(start, index).trim());
      start = index + operator.length + 2;
    } else if (text.startsWith(` ${operator === '&&' ? '||' : '&&'} `, index)) {
      return null;
    }
  }
  return [...terms, text.slice(start).trim()];
}

// One input term: `!?inputs.<name>` or `inputs.<name> ==|!= '<literal>'`.
const INPUT_TERM = /^(!?)inputs\.([a-z_]+)(?: (==|!=) '([^']*)')?$/;

// Each top-level conjunct that reads only inputs, alone or as a parenthesized disjunction.
function inputGuards(condition) {
  const text = conditionText(condition);
  const conjuncts = topLevelTerms(text, '&&') ?? [];
  return conjuncts.flatMap(conjunct => {
    const group = /^\((.*)\)$/.exec(conjunct);
    const terms = group ? topLevelTerms(group[1], '||') : [conjunct];
    const parsed = terms?.map(term => INPUT_TERM.exec(term));
    if (!parsed?.every(term => term && !(term[1] && term[3]))) return [];
    return [parsed.map(([, negated, name, operator, literal]) => ({ negated: Boolean(negated), name, operator, literal }))];
  });
}

const databaseReplayInputTerms = [
  { negated: false, name: 'suites', operator: '==', literal: 'pgtap' },
  { negated: false, name: 'reuse_database_replay' },
];

// GitHub reads an absent input as null: falsy and unequal to every literal. Unknown values select the job.
// String equality ignores case in GitHub expressions.
function inputTerm({ negated, operator, literal }, value) {
  if (value === undefined) return undefined;
  if (!operator) return Boolean(value) !== negated;
  const equal = typeof value === 'string' && value.toLowerCase() === literal.toLowerCase();
  return equal === (operator === '==');
}

function inputGuardSkips(condition, valueOf) {
  return inputGuards(condition).some(terms => {
    const values = terms.map(term => inputTerm(term, valueOf(term.name)));
    return values.every(value => value === false);
  });
}

function maxDispatchCases(jobs, event, callInputs, measure) {
  if (event !== 'workflow_dispatch' || callInputs) return measure({});
  // Count every combination of the input values that job guards test, and keep the widest.
  const domains = new Map();
  for (const job of Object.values(jobs)) {
    const terms = inputGuards(job.if).flat();
    if (job === jobs['database-replay-build']) terms.push(...databaseReplayInputTerms);
    for (const term of terms) {
      const domain = domains.get(term.name) ?? new Set();
      if (term.operator) domain.add(term.literal).add(null);
      else domain.add(false).add(true);
      domains.set(term.name, domain);
    }
  }
  let cases = [{}];
  for (const [name, domain] of domains) {
    cases = cases.flatMap(inputs => [...domain].map(value => ({ ...inputs, [name]: value })));
  }
  return Math.max(...cases.map(measure));
}

const SHARED_REUSABLE_WORKFLOW = /^OpsTechs3-Platform\/ci-workflows\/\.github\/workflows\/([\w.-]+\.ya?ml)@[0-9a-f]{40}$/;
const SHARED_REUSABLE_WEIGHTS = {
  'label-sync.yml': { schedule: 1, workflow_dispatch: 1 },
  'pr-hygiene-report.yml': { pull_request: 1, pull_request_target: 1 },
  'pr-hygiene.yml': { pull_request: 1, pull_request_target: 1, push: 1, schedule: 1 },
};

function calledMaxParallel(strategy, callInputs, event) {
  const limit = strategy?.['max-parallel'];
  if (typeof limit === 'number' && Number.isInteger(limit) && limit > 0) return limit;
  if (typeof limit !== 'string' || !callInputs) return null;
  const match = /^\$\{\{ github\.(workflow != '[^']+'|event_name == '([a-z_]+)') && (\d+) \|\| (\d+) \}\}$/.exec(limit.trim());
  if (!match) return null;
  return match[2] === undefined || match[2] === event ? Number(match[3]) : Number(match[4]);
}

function jobWeights(jobs, event, readWorkflow, count, callInputs, dispatchInputs) {
  const weights = {};
  // Reusable workflows receive each declared input's default when the caller omits it.
  // Use those defaults while evaluating non-PR call graphs so optional replay inputs do
  // not make both the cold and replay database producers appear active.
  const effectiveInputs = callInputs
    ? Object.fromEntries(Object.entries(callInputs).map(([name, definition]) => [name, definition?.default]))
    : dispatchInputs;
  for (const [id, job] of Object.entries(jobs)) {
    const condition = conditionText(job.if);
    // Count branch-dependent jobs conservatively. Only a top-level event guard can exclude a job.
    const eventGuard = leadingEvent.exec(condition);
    if (eventGuard && (eventGuard[1] === '==' ? eventGuard[2] !== event : eventGuard[2] === event)) continue;
    const absent = name => (callInputs ? !Object.hasOwn(callInputs, name) : event !== 'workflow_dispatch');
    if (id === 'database-replay-build' && condition.includes('inputs.suites')) {
      if (databaseReplayInputTerms.every(term => inputTerm(term, absent(term.name) ? null : effectiveInputs[term.name]) === false)) continue;
    } else if (id === 'database-pgtap' && condition.includes('inputs.suites')) {
      const pgtapOnly = { negated: false, name: 'suites', operator: '==', literal: 'pgtap' };
      if (inputTerm(pgtapOnly, absent(pgtapOnly.name) ? null : effectiveInputs[pgtapOnly.name]) === false
        && event === 'pull_request') continue;
    } else if (inputGuardSkips(condition, name => (absent(name) ? null : effectiveInputs[name]))) continue;
    // A reusable call inherits the event but can only read its declared inputs.
    const inputGuard = /^github\.event_name == '[a-z_]+' && inputs\.([a-z_]+)(?: == '[a-z_-]+')?$/.exec(condition);
    if (inputGuard && callInputs && !Object.hasOwn(callInputs, inputGuard[1])) continue;

    const matrix = job.strategy?.matrix;
    // Exclusions can only lower the width. Inclusions can add jobs beyond the static axes.
    if (Object.hasOwn(matrix ?? {}, 'include')) {
      throw new Error(`Cannot count hosted CI matrix for ${id}: include can add jobs`);
    }
    const maxParallel = count === peakHostedJobs ? calledMaxParallel(job.strategy, callInputs, event) : null;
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
    const declaredInputs = called?.on.workflow_call?.inputs;
    const literalInput = value => (typeof value === 'string' ? !value.includes('${{') :
      typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)));
    const suppliedInputs = called && declaredInputs
      ? Object.fromEntries(Object.entries(declaredInputs).map(([name, definition]) => {
        const supplied = job.with?.[name];
        const dynamic = typeof supplied === 'string' && supplied.includes('${{');
        return [name, { ...definition,
          // Dynamic caller expressions are unknown at admission time. Do not silently fall back
          // to a reusable workflow default when the caller supplies one.
          default: literalInput(supplied) ? supplied : dynamic ? undefined : definition.default,
        }];
      }))
      : (declaredInputs ?? {});
    weights[id] = legs * (called
      ? count(called.jobs, event, readWorkflow, suppliedInputs)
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
    # Jobs inherit the workflow's token permissions, run defaults and environment.
    inherited = {key: parsed[key] for key in ("permissions", "defaults", "env") if key in parsed}
    return "./" + file, {"name": parsed.get("name"), "on": parsed["on"], "jobs": parsed["jobs"], **inherited}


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
        # Jobs inherit the workflow's token permissions, run defaults and environment.
        fields = { "name" => parsed["name"], "on" => parsed.fetch("on"), "jobs" => parsed.fetch("jobs") }
        ["./#{file}", fields.merge(parsed.slice("permissions", "defaults", "env"))]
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
  return workflowEvents(workflow.on).includes(event);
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
    .filter(([path]) => Object.hasOwn(reserveWorkflows, path) && matchesAdmissionEvent(workflowAt(reserveWorkflows, path), 'push'))
    .map(([path, excluded]) => [path, width(reserveWorkflows, path, 'push', excluded)]));
  // PR admission can read a main revision that predates the publisher or PR hygiene workflow.
  for (const path of [devImagePublisher, prHygieneWorkflow]) {
    if (Object.hasOwn(reserveWorkflows, path) && matchesAdmissionEvent(workflowAt(reserveWorkflows, path), 'push')) {
      reserve[path] = width(reserveWorkflows, path, 'push');
    }
  }
  const legacyDeploy = workflowPath('deploy');
  if (Object.hasOwn(reserve, legacyDeploy)
      && Object.hasOwn(reserveWorkflows, deployFailureWorkflow)
      && workflowRunFollows(workflowAt(reserveWorkflows, deployFailureWorkflow),
        new Set([workflowAt(reserveWorkflows, legacyDeploy).name]), 'push')) {
    reserve[deployFailureWorkflow] = width(reserveWorkflows, deployFailureWorkflow, 'workflow_run');
  }
  const paths = file ? [`./.github/workflows/${file}`] : Object.keys(workflows);
  const selected = paths.map(path => [path, workflowAt(workflows, path)])
    .filter(([, workflow]) => matchesAdmissionEvent(workflow, event));
  if (!selected.length) throw new Error('No workflow matches the requested event');

  const downstreamNames = new Set(selected.map(([, workflow]) => workflow.name));
  const downstream = Object.entries(workflows)
    .filter(([, workflow]) => workflowRunFollows(workflow, downstreamNames, event));
  const planned = selected.reduce((total, [path]) => total + width(workflows, path, event), 0)
    + downstream.reduce((total, [path]) => total + width(workflows, path, 'workflow_run'), 0);
  return { planned, reserve, downstream: downstream.map(([path]) => path) };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const [sha, reserveSha, event, file] = args;
  if (args.length && (![sha, reserveSha].every(value => /^[a-f0-9]{40}$/.test(value ?? '')) ||
      !event || (file && !/^[\w.-]+\.ya?ml$/.test(file)))) {
    throw new Error('Expected candidate SHA, default-branch SHA, event and optional workflow filename');
  }
  const workflows = loadHostedWorkflows(process.cwd(), sha);
  const reserve = !sha || sha === reserveSha ? workflows : loadHostedWorkflows(process.cwd(), reserveSha);
  console.log(JSON.stringify(hostedAdmissionPlan(workflows, reserve, event ?? 'pull_request', file)));
}

module.exports = {
  countHostedJobs, hostedAdmissionPlan, loadHostedWorkflows, matrixAxisValues, matrixAxisWidth, peakHostedJobs, workflowAt, workflowEvents,
};
