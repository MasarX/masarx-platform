'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { checkHostedEventCeilings } = require('./check-hosted-event-ceilings.cjs');

const table = ceilings => ({
  version: 2,
  updated_at: '2026-12-02T00:00:00Z',
  actor: 'CI',
  reason: 'Regression fixture',
  events: Object.fromEntries(Object.entries(ceilings).map(([event, ceiling]) => [
    event, { ceiling, reservation_ttl_seconds: 600, reason: 'Fixture row' },
  ])),
});
const runner = { 'runs-on': 'ubuntu-24.04' };
const caller = './.github/workflows/caller.yml';
const reusable = './.github/workflows/reusable.yml';
const listener = './.github/workflows/listener.yml';
const job = (matrix, extra) => ({ ...runner, strategy: { matrix }, ...extra });

test('multiplies caller legs by reusable width and counts separate calls', () => {
  const workflows = {
    [caller]: {
      on: 'pull_request',
      jobs: {
        call: { strategy: { matrix: { region: ['north', 'south'] } }, uses: reusable },
        again: { uses: reusable },
      },
    },
    [reusable]: {
      on: { workflow_call: null },
      jobs: { build: job({ node: [20, 22, 24] }), lint: runner },
    },
  };
  assert.deepEqual(checkHostedEventCeilings(workflows, table({ pull_request: 12 })), { pull_request: 12 });
});

test('counts each workflow_run activity from each upstream run', () => {
  const workflows = {
    [caller]: { name: 'Primary', on: ['push'], jobs: { lint: runner } },
    [reusable]: { name: 'Other', on: { push: null }, jobs: { lint: runner } },
    [listener]: {
      on: { workflow_run: { workflows: ['Primary', 'Other'], types: ['requested', 'completed'] } },
      jobs: { report: job({ dimension: [1, 2] }) },
    },
  };
  assert.deepEqual(checkHostedEventCeilings(workflows, table({ push: 10, workflow_run: 2 })),
    { push: 10, workflow_run: 2 });
});

test('reports the event, computed width and ceiling when the graph grows', () => {
  const workflows = { [caller]: { on: 'push', jobs: { build: job({ id: [1, 2] }) } } };
  assert.throws(() => checkHostedEventCeilings(workflows, table({ push: 1 })),
    /push can start 2 hosted jobs \(ceiling 1\)/);
});

test('names the schema-invalid row', () => {
  assert.throws(() => checkHostedEventCeilings({}, table({ pull_request: -1 })),
    /Invalid .*\/events\/pull_request\/ceiling.*>= 0/);
});

test('requires a positive integer reservation TTL on every event row', () => {
  const ceilings = table({ issue_comment: 0 });
  assert.deepEqual(checkHostedEventCeilings({}, ceilings), {});

  const row = ceilings.events.issue_comment;
  delete row.reservation_ttl_seconds;
  assert.throws(() => checkHostedEventCeilings({}, ceilings),
    /Invalid .*\/events\/issue_comment.*required property 'reservation_ttl_seconds'/);

  for (const ttl of [0, -1, 1.5, '600', true]) {
    row.reservation_ttl_seconds = ttl;
    assert.throws(() => checkHostedEventCeilings({}, ceilings),
      /Invalid .*\/events\/issue_comment\/reservation_ttl_seconds/);
  }
});

test('allows a zero ceiling until the event gains a hosted job', () => {
  const ceilings = table({ issue_comment: 0 });
  assert.deepEqual(checkHostedEventCeilings({}, ceilings), {});

  const workflows = { [caller]: { on: 'issue_comment', jobs: { lint: runner } } };
  assert.throws(() => checkHostedEventCeilings(workflows, ceilings),
    /issue_comment can start 1 hosted jobs \(ceiling 0\)/);
});

test('rejects an uncovered event', () => {
  const workflows = { [caller]: { on: 'repository_dispatch', jobs: { lint: runner } } };
  assert.throws(() => checkHostedEventCeilings(workflows, table({ push: 1 })),
    /Missing hosted job ceiling for repository_dispatch/);
});

test('names the workflow and job with an unbounded matrix', () => {
  const workflows = {
    [caller]: { on: 'push', jobs: { shard: job('${{ fromJSON(needs.plan.outputs.matrix) }}') } },
  };
  assert.throws(() => checkHostedEventCeilings(workflows, table({ push: 1 })),
    /Cannot count hosted CI matrix for .*caller\.yml job shard/);
});

test('counts static matrix additions and exclusions', () => {
  const workflows = {
    [caller]: {
      on: 'push',
      jobs: {
        build: job({ os: ['linux', 'mac'], node: [20, 22],
          exclude: [{ os: 'mac', node: 20 }],
          include: [{ color: 'green' }, { os: 'windows', node: 22 }] }),
        extra: job({ include: [{ os: 'linux' }, { os: 'mac' }] }),
      },
    },
  };
  assert.deepEqual(checkHostedEventCeilings(workflows, table({ push: 6 })), { push: 6 });
});

test('uses the widest targeted dispatch or push ref class', () => {
  const workflows = {
    [caller]: { on: { workflow_dispatch: null, push: { branches: ['main'] } }, jobs: { a: runner } },
    [reusable]: { on: { workflow_dispatch: null, push: { tags: ['v*'] } }, jobs: { b: runner, c: runner } },
    [listener]: { on: ['push'], jobs: { d: runner } },
  };
  assert.deepEqual(checkHostedEventCeilings(workflows, table({ workflow_dispatch: 2, push: 3 })),
    { workflow_dispatch: 2, push: 3 });
});
