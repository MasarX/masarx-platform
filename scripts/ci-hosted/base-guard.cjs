'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { git, targetBase } = require('./target-policy.cjs');

function guardPlan(entry, base, read = git) {
  if (!['migrations.cjs', 'jest.cjs', 'install-policy.cjs'].includes(entry) || !/^[a-f0-9]{40}$/.test(base)) throw new Error('Invalid base guard identity');
  const names = [entry, 'target-policy.cjs'];
  if (entry === 'jest.cjs') names.push('diagnostics.cjs');
  // Old targets still run their original, self-contained migration guard.
  if (entry === 'migrations.cjs' &&
    read(['ls-tree', '-z', base, '--', 'scripts/ci-hosted/migration-functions.cjs'])) {
    names.push('migration-functions.cjs', 'sql-lexer.cjs');
  }
  const load = name => {
    const file = `scripts/ci-hosted/${name}`;
    if (!/^100644 blob [a-f0-9]{40}\t/.test(read(['ls-tree', '-z', base, '--', file]))) throw new Error('Base guard missing or not plain');
    return { name, content: read(['show', `${base}:${file}`], null) };
  };
  const plan = names.map(load);
  // Only newer target guards import the planner. Stage it from the same trusted tree.
  if (entry === 'jest.cjs' && plan[0].content.includes('shard-completeness.cjs')) {
    plan.push(load('shard-completeness.cjs'));
  }
  if (entry === 'jest.cjs' && plan[0].content.includes('test-selection-guard.cjs')) {
    plan.push(load('test-selection-guard.cjs'), load('jest-discovery.cjs'));
  }
  return plan;
}
function main() {
  const [entry, ...args] = process.argv.slice(2);
  const base = targetBase();
  const badArgs = entry === 'migrations.cjs' ? args.length !== 1 || args[0] !== base
    : entry === 'install-policy.cjs' ? args.length !== 0
      : args.length !== 1 || !['unit', 'ui'].includes(args[0]);
  if (badArgs) {
    throw new Error('Invalid base guard arguments');
  }
  const files = guardPlan(entry, base);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hosted-base-guard-'));
  try {
    for (const file of files) fs.writeFileSync(path.join(temp, file.name), file.content, { mode: 0o600 });
    console.log(`Using guard code from target base ${base}`);
    const result = spawnSync(process.execPath, [path.join(temp, entry), ...args], { stdio: 'inherit', env: process.env, timeout: 30 * 60000 });
    if (result.error || result.status === null) throw new Error('Base guard execution failed');
    process.exitCode = result.status;
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}
if (require.main === module) { try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; } }
module.exports = { guardPlan };
