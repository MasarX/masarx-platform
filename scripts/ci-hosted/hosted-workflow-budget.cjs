'use strict';

const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');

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

function conditionText(condition) {
  const text = String(condition ?? '').trim();
  return text.startsWith('${{') && text.endsWith('}}') ? text.slice(3, -2).trim() : text;
}

const unknown = Symbol('unknown workflow value');
const precedence = new Map([['||', 1], ['&&', 2], ['==', 3], ['!=', 3]]);
const inputName = node => node?.reference?.match(/^inputs\.([\w-]+)$/)?.[1];

function parseCondition(condition) {
  const source = conditionText(condition);
  const token = /\s*('(?:[^']|'')*'|[a-z_][\w-]*(?:\.[a-z_][\w-]*)*|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?|==|!=|&&|\|\||[!(),])/iy;
  let next = token.exec(source)?.[1];
  const toggles = new Set();

  function take() {
    if (!next) throw new SyntaxError('Expected a workflow expression token');
    const value = next;
    next = token.lastIndex === source.length ? undefined : token.exec(source)?.[1];
    if (!next && token.lastIndex !== source.length) throw new SyntaxError('Unsupported workflow expression token');
    return value;
  }

  function expect(value) {
    if (take() !== value) throw new SyntaxError('Unexpected workflow expression token');
  }

  function atom() {
    const value = take();
    if (value === '!') {
      const operand = atom();
      const name = inputName(operand);
      if (name) toggles.add(name);
      return { operator: '!', operand };
    }
    if (value === '(') {
      const group = expression();
      expect(')');
      return group;
    }
    if (value.startsWith("'")) return { value: value.slice(1, -1).replace(/''/g, "'") };
    if (/^-?\d/.test(value)) return { value: Number.isFinite(Number(value)) ? Number(value) : unknown };
    if (!/^[a-z_]/i.test(value)) throw new SyntaxError('Expected a workflow expression operand');
    const name = value.toLowerCase();
    if (name === 'true' || name === 'false') return { value: name === 'true' };
    if (next !== '(') return { reference: name };
    take();
    const args = [];
    if (next !== ')') {
      args.push(expression());
      while (next === ',') {
        take();
        args.push(expression());
      }
    }
    expect(')');
    return { function: name, args };
  }

  function expression(minimum = 1) {
    let left = atom();
    while ((precedence.get(next) ?? 0) >= minimum) {
      const operator = take();
      left = { operator, left, right: expression(precedence.get(operator) + 1) };
    }
    return left;
  }

  try {
    const node = expression();
    if (!next) return { node, toggles };
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof RangeError)) throw error;
  }
  return {};
}

function expressionValue(node, context) {
  if (Object.hasOwn(node, 'value')) return node.value;
  if (node.function === 'fromjson' && node.args.length === 1) {
    const argument = expressionValue(node.args[0], context);
    if (typeof argument === 'string') {
      try {
        const values = JSON.parse(argument);
        if (Array.isArray(values) && values.every(value => typeof value === 'string')) return values;
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
    }
  }
  const name = inputName(node);
  if (name) {
    if (Object.hasOwn(context.inputs ?? {}, name)) return context.inputs[name];
    const absent = context.callInputs
      ? !Object.keys(context.callInputs).some(key => key.toLowerCase() === name)
      : context.event !== 'workflow_dispatch';
    return absent ? '' : unknown;
  }
  return Object.hasOwn(context.github, node.reference) ? context.github[node.reference] : unknown;
}

function conditionResult(node, context, toggles = {}) {
  if (!node) return unknown;
  const matches = operand => conditionResult(operand, context, toggles);
  if (node.operator === '&&' || node.operator === '||') {
    const decisive = node.operator === '||';
    const left = matches(node.left);
    if (left === decisive) return decisive;
    const right = matches(node.right);
    if (right === decisive) return decisive;
    return left === unknown || right === unknown ? unknown : !decisive;
  }
  if (node.operator === '!') {
    const operand = matches(node.operand);
    return operand === unknown ? unknown : !operand;
  }
  if (node.operator === '==' || node.operator === '!=') {
    const left = expressionValue(node.left, context);
    const right = expressionValue(node.right, context);
    // Leave mixed-type coercions and comparisons of computed values at full width.
    if (left === unknown || typeof left !== typeof right || typeof left === 'object') return unknown;
    if (typeof left === 'string' && left !== right && /[^\x00-\x7f]/.test(left + right)) return unknown;
    const equal = typeof left === 'string' ? left.toLowerCase() === right.toLowerCase() : left === right;
    return node.operator === '==' ? equal : !equal;
  }
  if (node.function === 'contains' && node.args.length === 2) {
    const [values, item] = node.args.map(argument => expressionValue(argument, context));
    if (Array.isArray(values) && typeof item === 'string') {
      return values.some(value => value.toLowerCase() === item.toLowerCase());
    }
  }
  const value = expressionValue(node, context);
  if (Array.isArray(value)) return unknown;
  const name = inputName(node);
  return value === unknown
    ? (name && Object.hasOwn(toggles, name) ? toggles[name] : unknown)
    : Boolean(value);
}

function maxDispatchCases(conditions, context, measure) {
  const { event, callInputs, inputs, dispatchDefinitions } = context;
  if (event !== 'workflow_dispatch' || callInputs) return measure(context, {});

  const choices = new Map();
  for (const [name, definition] of Object.entries(dispatchDefinitions ?? {})) {
    const key = name.toLowerCase();
    const options = definition?.options;
    if (Object.hasOwn(inputs ?? {}, key) || definition?.type !== 'choice' ||
        !Array.isArray(options) || !options.length || !options.every(value => typeof value === 'string')) continue;
    const values = new Set(options);
    if (typeof definition.default === 'string') values.add(definition.default);
    else if (!definition.required) values.add('');
    choices.set(key, [...values]);
  }

  // Positive-only guards can all run together. A negative guard needs both possible values counted.
  const toggles = new Set(Object.values(conditions).flatMap(condition => [...(condition.toggles ?? [])])
    .filter(name => !choices.has(name) && !Object.hasOwn(inputs ?? {}, name)));
  let toggleCases = [{}];
  // Beyond this bound, leaving the boolean inputs unknown gives a conservative count.
  if (toggles.size <= 8) {
    for (const name of toggles) {
      toggleCases = toggleCases.flatMap(values => [
        { ...values, [name]: false }, { ...values, [name]: true },
      ]);
    }
  }

  // Evaluate the choice product lazily so only one combination is in use at a time.
  const domains = [...choices];
  function worstCase(index, selected) {
    if (index === domains.length) {
      const dispatch = { ...context, inputs: selected };
      return Math.max(...toggleCases.map(values => measure(dispatch, values)));
    }
    const [name, values] = domains[index];
    let worst = 0;
    for (const value of values) {
      worst = Math.max(worst, worstCase(index + 1, { ...selected, [name]: value }));
    }
    return worst;
  }
  return worstCase(0, inputs);
}

function jobContext(event, { ref, sha, inputs, upstream, dispatchDefinitions } = {}) {
  const github = { 'github.event_name': event };
  if (ref) {
    github['github.ref'] = ref;
    github['github.ref_type'] = ref.startsWith('refs/tags/') ? 'tag' : 'branch';
  }
  if (sha) github['github.sha'] = sha;
  if (upstream) {
    github['github.event.workflow_run.event'] = upstream.event;
    if (upstream.branch) github['github.event.workflow_run.head_branch'] = upstream.branch;
  }
  return { event, inputs, github, dispatchDefinitions };
}

function dispatchValues(definitions, operation) {
  if (!operation) return undefined;
  const submitted = Object.fromEntries(
    Object.entries(operation.inputs ?? {}).map(([name, value]) => [name.toLowerCase(), value]),
  );
  const values = Object.create(null);
  for (const [name, definition] of Object.entries(definitions ?? {})) {
    const key = name.toLowerCase();
    if (!Object.hasOwn(submitted, key)) {
      if (operation.useInputDefaults !== false && Object.hasOwn(definition, 'default')) {
        values[key] = definition.default;
      }
      continue;
    }
    const value = submitted[key];
    if (definition.type === 'boolean') {
      if (value === 'true' || value === 'false') values[key] = value === 'true';
    } else if (definition.type === 'number') {
      if (value.trim() && Number.isFinite(Number(value))) values[key] = Number(value);
    } else {
      values[key] = value;
    }
  }
  return values;
}

function validateJobs(jobs, file) {
  const mapping = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  if (!mapping(jobs) || !Object.keys(jobs).length) {
    throw new Error(`Expected a nonempty jobs mapping in ${file ?? 'workflow'}`);
  }
  for (const [id, job] of Object.entries(jobs)) {
    if (!/^[a-z_][\w-]*$/i.test(id) || !mapping(job) || (file && !Object.keys(job).length)) {
      throw new Error(`Invalid job entry in ${file ?? 'workflow'}`);
    }
  }
}

function jobConditions(jobs) {
  validateJobs(jobs);
  return Object.fromEntries(Object.entries(jobs).map(([id, job]) => [id, parseCondition(job.if)]));
}

function jobWeights(jobs, conditions, context, readWorkflow, count, toggles) {
  const { event } = context;
  const weights = new Map();
  for (const [id, job] of Object.entries(jobs)) {
    if (conditionResult(conditions[id].node, context, toggles) === false) continue;

    const matrix = job.strategy?.matrix;
    // Exclusions can only lower the width. Inclusions can add jobs beyond the static axes.
    if (Object.hasOwn(matrix ?? {}, 'include')) {
      throw new Error(`Cannot count hosted CI matrix for ${id}: include can add jobs`);
    }
    const legs = matrix === undefined ? 1 : matrixAxisWidth(matrix, id, event);

    if (job.uses && !/^\.\/\.github\/workflows\/[\w.-]+\.ya?ml$/.test(job.uses)) {
      throw new Error(`Cannot count hosted CI jobs for ${id}: expected a local reusable workflow`);
    }
    const called = job.uses ? readWorkflow(job.uses) : null;
    // Reusable workflows inherit the GitHub context and have their own input scope.
    weights.set(id, legs * (called
      ? count(called.jobs, readWorkflow, {
        ...context, inputs: undefined, callInputs: called.on.workflow_call?.inputs ?? {},
      })
      : 1));
  }
  return weights;
}

function totalWidth(jobs, readWorkflow, context) {
  const conditions = jobConditions(jobs);
  return maxDispatchCases(conditions, context, (dispatch, toggles) => {
    let total = 0;
    for (const weight of jobWeights(jobs, conditions, dispatch, readWorkflow, totalWidth, toggles).values()) {
      total += weight;
    }
    return total;
  });
}

function peakWidth(jobs, readWorkflow, context, excluded = []) {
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
    return Math.max(peak(rest, weights), weights.get(first) + peak(independent, weights));
  }

  const conditions = jobConditions(jobs);
  return maxDispatchCases(conditions, context, (dispatch, toggles) => {
    const weights = jobWeights(jobs, conditions, dispatch, readWorkflow, peakWidth, toggles);
    return peak([...weights.keys()].filter(id => !excluded.includes(id)), weights);
  });
}

function countHostedJobs(jobs, event, readWorkflow, { callInputs = null, dispatchDefinitions } = {}) {
  return totalWidth(jobs, readWorkflow, { ...jobContext(event, { dispatchDefinitions }), callInputs });
}

function peakHostedJobs(jobs, event, readWorkflow, { callInputs = null, dispatchDefinitions, excluded = [] } = {}) {
  return peakWidth(jobs, readWorkflow, { ...jobContext(event, { dispatchDefinitions }), callInputs }, excluded);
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
  for (const [file, workflow] of Object.entries(workflows)) validateJobs(workflow.jobs, file);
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

function workflowRunBudget(defaultWorkflows, sources, event, branch, defaultRef, width) {
  const counts = new Map();
  const listeners = Object.entries(defaultWorkflows).filter(([, workflow]) => workflow.on.workflow_run);
  let parents = sources.map(([file, workflow]) => [workflow.name ?? file.slice(2), 1]);
  // GitHub can start up to three successive workflow_run listeners after an initial workflow.
  for (let depth = 0; depth < 3 && parents.length; depth++) {
    const next = [];
    for (const [path, workflow] of listeners) {
      const trigger = workflow.on.workflow_run;
      const matching = parents.reduce((sum, [name, count]) =>
        sum + (trigger.workflows?.includes(name) ? count : 0), 0);
      if (!matching) continue;
      const activities = trigger.types ?? ['requested', 'in_progress', 'completed'];
      const launches = matching * new Set(activities).size;
      const jobs = width(defaultWorkflows, path, 'workflow_run', {
        ref: defaultRef,
        upstream: depth === 0 ? { event, branch } : { event: 'workflow_run' },
      });
      if (jobs) counts.set(path, (counts.get(path) ?? 0) + launches * jobs);
      // A run may emit events even if all of its jobs are skipped.
      next.push([workflow.name ?? path.slice(2), launches]);
    }
    parents = next;
  }
  return counts;
}

const workflowPath = name => `./.github/workflows/${name}.yml`;
const buildWorkflow = workflowPath('public-ci');
const mainPushWorkflows = {
  [workflowPath('deploy')]: ['console-v2-stg', 'landing-stg'],
  [workflowPath('codeql')]: [],
  [workflowPath('warm-ci-npm-cache')]: [],
  [workflowPath('main-fast-guard')]: [],
};
const devImagePublisher = workflowPath('dev-container-images');

function hostedAdmissionPlan(workflows, reserveWorkflows, event, file, operation,
  defaultWorkflows = reserveWorkflows) {
  const defaultBranch = operation?.defaultBranch ?? 'main';
  const defaultRef = `refs/heads/${defaultBranch}`;
  const targetDefaultRef = `refs/heads/${operation?.targetDefaultBranch ?? defaultBranch}`;

  function width(source, path, sourceEvent, target, excluded) {
    const workflow = workflowAt(source, path);
    const dispatchDefinitions = workflow.on.workflow_dispatch?.inputs;
    return peakWidth(workflow.jobs, called => workflowAt(source, called),
      jobContext(sourceEvent, { ...target, dispatchDefinitions }), excluded);
  }

  const reserve = Object.fromEntries(Object.entries(mainPushWorkflows)
    .filter(([path]) => matchesAdmissionEvent(workflowAt(reserveWorkflows, path), 'push'))
    .map(([path, excluded]) => [path, width(reserveWorkflows, path, 'push', { ref: defaultRef }, excluded)]));
  // PR admission can read a main revision that predates the publisher.
  if (Object.hasOwn(reserveWorkflows, devImagePublisher)) {
    reserve[devImagePublisher] = width(reserveWorkflows, devImagePublisher, 'push', { ref: defaultRef });
  }
  const pushSources = Object.keys(reserve).map(path => [path, workflowAt(reserveWorkflows, path)]);
  const pushListeners = workflowRunBudget(reserveWorkflows, pushSources, 'push', defaultBranch, defaultRef, width);
  for (const [path, jobs] of pushListeners) {
    reserve[path] = (reserve[path] ?? 0) + jobs;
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

  const target = operation ?? {};
  const branch = target.ref?.startsWith('refs/heads/') ? target.ref.slice('refs/heads/'.length) : undefined;
  const downstream = workflowRunBudget(defaultWorkflows, selected, event, branch, targetDefaultRef, width);
  const planned = selected.reduce((total, [path, workflow]) => {
    const inputs = event === 'workflow_dispatch' ? dispatchValues(workflow.on.workflow_dispatch?.inputs, operation) : undefined;
    return total + width(workflows, path, event, { ...target, inputs });
  }, 0)
    + [...downstream.values()].reduce((total, jobs) => total + jobs, 0);
  return { planned, reserve, mergeGroup, downstream: [...downstream.keys()] };
}

const contractFile = 'config/ci/hosted-dispatch.json';
const budgetCommand = 'node scripts/ci-hosted/base-guard.cjs hosted-workflow-budget.cjs';

function dispatchContract(sha) {
  return JSON.parse(sha
    ? execFileSync('git', ['show', `${sha}:${contractFile}`], { encoding: 'utf8', timeout: 5000 })
    : readFileSync(contractFile, 'utf8'));
}

// The base guard in required CI checks every possible replacement for a moving
// default branch. A listener can run against yet another revision, so its bound
// is independent of whether it currently has any eligible jobs.
function checkDispatchContract(workflows, contract) {
  const read = file => workflowAt(workflows, file);
  const ci = read(buildWorkflow);
  const guard = ci.jobs['append-only']?.steps?.find(step => step.run === budgetCommand);
  if (!['pull_request', 'merge_group'].every(event => matchesAdmissionEvent(ci, event)) ||
      !ci.jobs['ci-gate']?.needs?.includes('append-only') || !guard || guard['continue-on-error'] ||
      guard.if !== "github.event_name == 'pull_request' || github.event_name == 'merge_group'") {
    throw new Error('Dispatch ceilings require the base guard in ci-gate');
  }
  const parents = new Set(Object.values(contract.listeners).flatMap(rule => rule.parents.map(p => p.toLowerCase())));
  const topic = read(workflowPath('nightly-topic'));
  const job = topic.jobs['extended-tests'];
  if (Object.keys(topic.jobs).length !== 1 || !job || job.uses || job.strategy || Object.hasOwn(job, 'if') || job.environment ||
      job['runs-on'] !== 'ubuntu-24.04' || job['cache-mode'] !== 'none' || job.permissions?.contents !== 'read' ||
      Object.keys(job.permissions).length !== 1 || parents.has(topic.name.toLowerCase())) {
    throw new Error('Expected a single diagnostic job with read-only contents, no Actions cache and no listeners');
  }
  for (const [path, workflow] of Object.entries(workflows)) {
    const file = path.split('/').at(-1);
    function check(context, limit) {
      const peak = peakWidth(workflow.jobs, read, context);
      if (!Number.isSafeInteger(limit) || peak > limit) {
        throw new Error(`${file} needs ${peak} jobs, exceeding its dispatch ceiling of ${limit}`);
      }
    }
    if (matchesAdmissionEvent(workflow, 'workflow_dispatch')) {
      const rule = contract.dispatch[file];
      if (!rule || rule.name !== workflow.name) throw new Error(`Unbounded dispatch in ${file}`);
      const dispatchDefinitions = workflow.on.workflow_dispatch?.inputs;
      check(jobContext('workflow_dispatch', { dispatchDefinitions }), rule.peak);
      for (const [key, limits] of Object.entries(rule.choices ?? {})) {
        // A choice can be introduced after the ceiling is installed. Once
        // selectable, every combination with the other inputs must fit.
        const names = Object.keys(dispatchDefinitions ?? {}).filter(name => name.toLowerCase() === key);
        if (!names.length) continue;
        if (names.length !== 1 || names[0] !== key) throw new Error(`Ambiguous choice input in ${file}`);
        const choice = dispatchDefinitions[key];
        if (choice.type !== 'choice') throw new Error(`Expected choice input ${key} in ${file}`);
        for (const [value, limit] of Object.entries(limits)) {
          check(jobContext('workflow_dispatch', { dispatchDefinitions, inputs: { [key]: value } }), limit);
        }
      }
    }
    if (matchesAdmissionEvent(workflow, 'workflow_run')) {
      const rule = contract.listeners[file];
      const trigger = workflow.on.workflow_run;
      if (!rule || !Array.isArray(trigger?.workflows) || !trigger.workflows.length ||
          !trigger.workflows.every(name => rule.parents.includes(name)) ||
          trigger.types?.length !== 1 || trigger.types[0] !== 'completed' ||
          !workflow.name || parents.has(workflow.name.toLowerCase())) {
        throw new Error(`Unbounded workflow_run listener in ${file}`);
      }
      check(jobContext('workflow_run', { upstream: { event: 'workflow_dispatch' } }), rule.peak);
    }
  }
}

function boundDispatch(plan, workflows, defaults, file, operation, contract) {
  checkDispatchContract(defaults, contract);
  const path = `./.github/workflows/${file}`;
  const source = workflowAt(workflows, path);
  const moving = operation.ref === `refs/heads/${operation.targetDefaultBranch}`;
  let direct;
  if (moving) {
    const rule = contract.dispatch[file];
    if (!rule || source.name !== rule.name) throw new Error('Dispatch has no default-branch ceiling');
    direct = rule.peak;
    for (const [key, limits] of Object.entries(rule.choices ?? {})) {
      const choice = source.on.workflow_dispatch?.inputs?.[key];
      const value = operation.inputs?.[key];
      if (choice?.type === 'choice' && choice.options?.includes(value) && Object.hasOwn(limits, value)) {
        direct = Math.min(direct, limits[value]);
      }
    }
  } else {
    // A tag or original run pins the source graph. Do not reuse today's
    // dispatch name or inputs for a historical run.
    const dispatchDefinitions = source.on.workflow_dispatch?.inputs;
    direct = peakWidth(source.jobs, called => workflowAt(workflows, called), jobContext('workflow_dispatch', {
      ...operation, dispatchDefinitions, inputs: dispatchValues(dispatchDefinitions, operation),
    }));
  }
  const listeners = Object.entries(contract.listeners).filter(([, rule]) =>
    rule.peak && rule.parents.some(parent => parent.toLowerCase() === source.name?.toLowerCase()));
  const planned = direct + listeners.reduce((sum, [, rule]) => sum + rule.peak, 0);
  if (planned < plan.planned) throw new Error('Dispatch ceiling does not cover the selected graph');
  return { ...plan, planned, downstream: listeners.map(([name]) => `./.github/workflows/${name}`), bounded: true };
}

if (require.main === module && process.argv[2] === '--check-dispatch') {
  const contract = dispatchContract(process.argv[3]);
  require('node:assert/strict').deepEqual(dispatchContract('HEAD'), contract,
    'Changing dispatch ceilings requires a coordinated rollout after existing holds drain');
  checkDispatchContract(loadHostedWorkflows(process.cwd(), 'HEAD'), contract);
} else if (require.main === module) {
  const args = process.argv.slice(2);
  const [sha, reserveSha, event, file, contextFlag] = args;
  if (args.length && (![sha, reserveSha].every(value => /^[a-f0-9]{40}$/.test(value ?? '')) ||
      !event || (file && !/^[\w.-]+\.ya?ml$/.test(file)))) {
    throw new Error('Expected candidate SHA, default-branch SHA, event and optional workflow filename');
  }
  const workflows = loadHostedWorkflows(process.cwd(), sha);
  const reserveRoot = process.env.HOSTED_RUNNER_RESERVE_SOURCE_DIR || process.cwd();
  const reserve = !sha || (sha === reserveSha && reserveRoot === process.cwd())
    ? workflows : loadHostedWorkflows(reserveRoot, reserveSha);
  const operation = contextFlag === '--context' ? JSON.parse(readFileSync(0, 'utf8')) : undefined;
  const defaultSha = operation?.targetDefaultSha;
  if (defaultSha && !/^[a-f0-9]{40}$/.test(defaultSha)) throw new Error('Expected target default-branch SHA');
  let defaults = reserve;
  if (defaultSha && (defaultSha !== reserveSha || reserveRoot !== process.cwd())) {
    defaults = defaultSha === sha ? workflows : loadHostedWorkflows(process.cwd(), defaultSha);
  }
  const plan = hostedAdmissionPlan(workflows, reserve, event ?? 'pull_request', file, operation, defaults);
  const bounded = event === 'workflow_dispatch' && operation?.requireBound;
  console.log(JSON.stringify(bounded
    ? boundDispatch(plan, workflows, defaults, file, operation, dispatchContract(defaultSha)) : plan));
}

module.exports = {
  boundDispatch, checkDispatchContract, dispatchContract,
  countHostedJobs, hostedAdmissionPlan, loadHostedWorkflows, matrixAxisWidth, peakHostedJobs, workflowAt, workflowEvents,
};
