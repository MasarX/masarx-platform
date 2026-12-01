const { createHash } = require('node:crypto');
const { appendFileSync, readdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const Ajv = require('ajv/dist/2020').default;
const addFormats = require('ajv-formats');
const { lexSqlForIsolation, splitTopLevelSqlStatements } = require('../ops/pr-validation-focused-isolation');
const { trackMigrationRoutines } = require('../ops/ci/migration-routines');
const approvalSchema = require('../../config/deploy/destructive-migrations.schema.json');

const keyword = token => token?.type === 'identifier' ? token.value : '';
const migrationName = new RegExp(approvalSchema.items.properties.file.pattern);
const approvalPath = 'config/deploy/destructive-migrations.json';
const validateApprovals = addFormats(new Ajv()).compile(approvalSchema);

function tokensAtLevel(tokens) {
  const outer = [];
  let depth = 0;
  for (const token of tokens) {
    if (token.type === 'symbol' && token.value === ')') {
      if (depth === 0) break;
      depth--;
    }
    if (depth === 0) outer.push(token);
    if (token.type === 'symbol' && token.value === '(') depth++;
  }
  return outer;
}

function narrowsDelete(tokens) {
  const outer = tokensAtLevel(tokens);
  const where = outer.find(token => keyword(token) === 'where');
  if (!where) return false;
  const returning = outer.find(token => keyword(token) === 'returning');
  const end = returning ? tokens.indexOf(returning) : tokens.indexOf(outer.at(-1)) + 1;
  const predicate = tokens.slice(tokens.indexOf(where) + 1, end);
  return predicate.length > 0 && !obviousTautology(predicate);
}

function obviousTautology(tokens) {
  const outer = tokensAtLevel(tokens);
  if (outer.length === 2 && outer[0].value === '(' && outer[1].value === ')') {
    return obviousTautology(tokens.slice(1, -1));
  }
  const or = outer.find(token => keyword(token) === 'or');
  if (or) {
    const index = tokens.indexOf(or);
    return obviousTautology(tokens.slice(0, index)) || obviousTautology(tokens.slice(index + 1));
  }
  const and = outer.find(token => keyword(token) === 'and');
  if (and) {
    const index = tokens.indexOf(and);
    return obviousTautology(tokens.slice(0, index)) && obviousTautology(tokens.slice(index + 1));
  }
  if (tokens.length === 1) return keyword(tokens[0]) === 'true';
  const [left, operator, right] = tokens;
  return tokens.length === 3 && left.type === 'number' && operator.value === '=' &&
    right.type === 'number' && left.value === right.value;
}

function destructiveAlter(tokens) {
  const outer = tokensAtLevel(tokens);
  const domain = keyword(outer[1]) === 'domain';
  const table = keyword(outer[1]) === 'table';
  return outer.some((token, index) => {
    const word = keyword(token);
    if (index < 3 || outer[index - 1]?.value === '.') return false;
    if (['drop', 'rename'].includes(word)) {
      return word !== 'drop' || keyword(outer[index + 1]) !== 'not';
    }
    const next = keyword(outer[index + 1]);
    if (word === 'set' && next === 'schema') return true;
    if (domain && word === 'set' && next === 'not' && keyword(outer[index + 2]) === 'null') return true;
    if (word === 'add' && (table || domain) &&
        ['constraint', 'check', 'foreign', 'primary', 'unique', 'exclude'].includes(next)) return true;
    if (word !== 'alter') return false;
    const column = index + (['column', 'attribute'].includes(keyword(outer[index + 1])) ? 2 : 1);
    const action = outer.slice(column + 1, column + 4).map(keyword).join(' ');
    // Without the old column definition, a type change cannot be proved to widen it.
    return /^(?:type\b|set (?:data type|not null)\b)/.test(action);
  });
}

function statementRisk(tokens, inBlock, inRoutine = false) {
  for (const [index, token] of tokens.entries()) {
    const word = keyword(token);
    if (word === 'delete' && keyword(tokens[index + 1]) === 'from' && !narrowsDelete(tokens.slice(index + 2))) {
      return 'unscoped delete';
    }
    const previous = keyword(tokens[index - 1]);
    const routineExecute = inRoutine && word === 'execute' && ['query', 'in', 'for'].includes(previous);
    if (index > 0 && (!inBlock || !['begin', 'then', 'else', 'loop'].includes(previous)) && !routineExecute) continue;
    if (['drop', 'truncate', 'rename'].includes(word) || word === 'alter' && destructiveAlter(tokens.slice(index))) {
      return 'destructive schema change';
    }
    if (inBlock && word === 'execute') {
      const expression = tokens.slice(index + 1);
      const template = keyword(expression[0]) === 'format' && expression[1]?.value === '(';
      const literal = template ? expression[2] : expression.length === 1 && expression[0];
      const sql = literal?.literal ?? literal?.body;
      if (sql === undefined || template && !/^(?:[^%]|%[%ILil])*$/.test(sql)) return 'dynamic SQL could not be screened';
      const rendered = template ? sql.replace(/%([%ILil])/g, (_, code) => code === '%' ? '%' : 'placeholder') : sql;
      const risk = lexedRisk(lexSqlForIsolation(rendered));
      if (risk) return risk;
    }
  }
  return '';
}

function lexedRisk(lexed, inBlock = false) {
  if (lexed.errors.length || lexed.metaCommands.length) return 'SQL could not be screened';
  for (const { tokens } of splitTopLevelSqlStatements(lexed)) {
    const risk = statementRisk(tokens, inBlock);
    if (risk) return risk;
    if (!inBlock && keyword(tokens[0]) === 'do') {
      const body = tokens.find(token => ['dollar_body', 'string'].includes(token.type));
      if (!body) return 'SQL block could not be screened';
      const blockRisk = lexedRisk(lexSqlForIsolation(body.body ?? body.literal), true);
      if (blockRisk) return blockRisk;
    }
  }
  return '';
}

function sqlRisk(sql) {
  const lexed = lexSqlForIsolation(sql);
  const risk = lexedRisk(lexed);
  if (risk) return risk;

  const { routines } = trackMigrationRoutines(lexed);
  for (const routine of routines) {
    if (!routine.statements || routine.lexed?.errors.length || routine.lexed?.metaCommands.length) {
      return 'same-file routine: SQL routine body could not be screened';
    }
    for (const tokens of routine.statements) {
      const bodyRisk = statementRisk(tokens, true, true);
      if (bodyRisk) return `same-file routine: ${bodyRisk}`;
    }
  }
  return '';
}

function inspectPendingMigrations(directory, appliedRevision, approvals) {
  if (!/^\d{10,14}$/.test(appliedRevision)) throw new Error('Invalid applied migration revision');
  if (!validateApprovals(approvals)) {
    const [, index, field] = validateApprovals.errors[0].instancePath.split('/');
    if (index === undefined) return { risks: [`${approvalPath} must contain an array of approval rows.`] };
    const file = approvals[index]?.file;
    const row = `approval row ${Number(index) + 1}${field ? ` (${field})` : ''}`;
    const name = typeof file === 'string' && migrationName.test(file) ? `${file}: ` : '';
    return { risks: [`${name}${row} is invalid in ${approvalPath}.`] };
  }
  const approvalsByFile = new Map();
  for (const [index, { file, sha256 }] of approvals.entries()) {
    const row = index + 1;
    const previous = approvalsByFile.get(file);
    if (previous) return { risks: [`${file}: duplicate approval rows ${previous.row} and ${row} in ${approvalPath}.`] };
    approvalsByFile.set(file, { sha256, row });
  }
  const risks = [];
  let receiptGuardPending = false;
  const versions = new Set();
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const name = entry.name;
    if (!/\.sql$/i.test(name)) continue;
    const match = migrationName.exec(name);
    if (!entry.isFile() || !match || versions.has(match[1])) throw new Error('Invalid migration inventory');
    const revision = match[1];
    versions.add(revision);
    if (revision <= appliedRevision) continue;
    const bytes = readFileSync(join(directory, name));
    const sql = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    // Receipt guards compare the live plan against this predecessor row.
    receiptGuardPending ||= /\bmarketplace_review_readback_state_v1\b/i.test(sql) && /'plan_after'/i.test(sql);
    const risk = sqlRisk(sql);
    if (!risk) continue;
    const approval = approvalsByFile.get(name);
    if (!approval) {
      risks.push(`${name} (${risk}; no approval row in ${approvalPath})`);
    } else if (approval.sha256 !== createHash('sha256').update(bytes).digest('hex')) {
      risks.push(`${name} (${risk}; SHA-256 mismatch for approval row ${approval.row} in ${approvalPath})`);
    }
  }
  return { risks: risks.sort(), receiptGuardPending };
}

function pendingRisks(directory, appliedRevision, approvals) {
  return inspectPendingMigrations(directory, appliedRevision, approvals).risks;
}

function inspectDeployMigrations() {
  let approvals;
  try {
    approvals = JSON.parse(readFileSync(join(__dirname, '../..', approvalPath), 'utf8'));
  } catch {
    return { risks: [`${approvalPath} is missing, unreadable or invalid JSON.`] };
  }
  return inspectPendingMigrations('supabase/migrations', process.env.APPLIED_MIGRATION_REVISION, approvals);
}

if (require.main === module) {
  let result;
  try {
    result = inspectDeployMigrations();
  } catch {
    result = { risks: ['The linked migration history or local migration inventory could not be verified.'] };
  }
  if (result.risks.length) {
    const lines = result.risks.map(reason => `- ${reason}`);
    const summary = ['## Deployment held by the pending migration screen', '', ...lines, ''].join('\n');
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
    process.exitCode = 1;
  } else {
    console.log(result.receiptGuardPending ? 'receipt_guarded' : 'passed');
  }
}

module.exports = { inspectPendingMigrations, pendingRisks, sqlRisk };
