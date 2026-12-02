'use strict';

const fs = require('node:fs');
const path = require('node:path');
const Ajv = require('ajv/dist/2020').default;
const addFormats = require('ajv-formats');
const {
  countHostedJobs, matrixLegs, readWorkflowYaml, workflowAt, workflowEvents,
} = require('./hosted-workflow-budget.cjs');
const schema = require('../../config/ci/hosted-event-ceilings.schema.json');

const tablePath = 'config/ci/hosted-event-ceilings.json';
const workflowRunActivities = ['requested', 'in_progress', 'completed'];
const validateTable = addFormats(new Ajv({ allErrors: true })).compile(schema);

function hostedEventWidths(workflows) {
  const entries = Object.entries(workflows);
  const sources = new Set(entries.map(([file, workflow]) => (workflow.name ?? path.basename(file)).toLowerCase()));
  // An unfiltered listener can also receive a source other filters do not name.
  sources.add('');
  const listeners = [];
  const eventFiles = new Map();
  for (const [file, workflow] of entries) {
    for (const [job, definition] of Object.entries(workflow.jobs)) {
      matrixLegs(definition.strategy?.matrix, file + ' job ' + job);
    }
    for (const event of workflowEvents(workflow.on)) {
      if (event === 'workflow_call') continue;
      if (!eventFiles.has(event)) eventFiles.set(event, []);
      eventFiles.get(event).push(file);
      if (event !== 'workflow_run') continue;

      const trigger = workflow.on.workflow_run;
      const names = trigger?.workflows?.map(name => name.toLowerCase());
      for (const name of names ?? []) sources.add(name);
      listeners.push({ file, names, types: trigger?.types ?? workflowRunActivities });
    }
  }

  function targets(source, activity) {
    return listeners.filter(({ names, types }) =>
      (!names || names.includes(source)) && types.includes(activity));
  }

  const memo = new Map();
  function runWidth(file, event, remaining) {
    const key = JSON.stringify([file, event, remaining]);
    if (memo.has(key)) return memo.get(key);
    const workflow = workflowAt(workflows, file);
    let count = countHostedJobs(workflow.jobs, event, called => workflowAt(workflows, called), null, [file]);

    // GitHub allows three workflow_run levels. Count each activity and upstream run separately.
    if (remaining > 0) {
      const source = (workflow.name ?? path.basename(file)).toLowerCase();
      for (const activity of workflowRunActivities) {
        for (const listener of targets(source, activity)) {
          count += runWidth(listener.file, 'workflow_run', remaining - 1);
        }
      }
    }

    memo.set(key, count);
    return count;
  }

  function eventWidth(event, files) {
    if (event === 'workflow_run') {
      let widest = 0;
      for (const source of sources) {
        for (const activity of workflowRunActivities) {
          const count = targets(source, activity)
            .reduce((sum, { file }) => sum + runWidth(file, event, 2), 0);
          widest = Math.max(widest, count);
        }
      }
      return widest;
    }

    const width = file => runWidth(file, event, 3);
    if (event === 'workflow_dispatch') return Math.max(...files.map(width));
    if (event === 'push') {
      // A push event refers to either a branch or a tag. Other filters may overlap.
      const refWidth = (ref, other) => files.reduce((sum, file) => {
        const { on } = workflowAt(workflows, file);
        const filters = Object.hasOwn(on, 'push') ? on.push ?? {} : {};
        const restricts = key => Object.hasOwn(filters, key) || Object.hasOwn(filters, key + '-ignore');
        return sum + (restricts(other) && !restricts(ref) ? 0 : width(file));
      }, 0);
      return Math.max(refWidth('branches', 'tags'), refWidth('tags', 'branches'));
    }
    return files.reduce((sum, file) => sum + width(file), 0);
  }

  return Object.fromEntries([...eventFiles].map(([event, files]) => [event, eventWidth(event, files)]));
}

function checkHostedEventCeilings(workflows, table) {
  if (!validateTable(table)) {
    const errors = validateTable.errors.map(error => {
      const row = error.params.propertyName ?? (error.instancePath || 'table');
      return row + ' ' + error.message;
    });
    throw new Error('Invalid ' + tablePath + ': ' + errors.join('; '));
  }

  const widths = hostedEventWidths(workflows);
  const errors = [];
  for (const [event, width] of Object.entries(widths)) {
    if (!Object.hasOwn(table.events, event)) {
      errors.push('Missing hosted job ceiling for ' + event);
    } else if (width > table.events[event].ceiling) {
      errors.push(event + ' can start ' + width + ' hosted jobs (ceiling ' + table.events[event].ceiling + ')');
    }
  }
  if (errors.length) throw new Error(errors.join('\n'));
  return widths;
}

if (require.main === module) {
  try {
    const directory = '.github/workflows';
    const files = fs.readdirSync(directory).filter(file => /\.ya?ml$/.test(file));
    if (!files.length) throw new Error('No workflow definitions found');
    const workflows = Object.fromEntries(files.map(file => {
      const workflow = './' + directory + '/' + file;
      return [workflow, readWorkflowYaml(workflow)];
    }));
    const table = JSON.parse(fs.readFileSync(tablePath, 'utf8'));
    for (const [event, width] of Object.entries(checkHostedEventCeilings(workflows, table))) {
      console.log(event + ': ' + width + '/' + table.events[event].ceiling + ' hosted jobs');
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { checkHostedEventCeilings };
