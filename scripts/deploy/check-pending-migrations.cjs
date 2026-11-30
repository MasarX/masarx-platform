const { appendFileSync, readdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { lexSqlForIsolation, splitTopLevelSqlStatements } = require('../ops/pr-validation-focused-isolation');

const keyword = token => token?.type === 'identifier' ? token.value : '';
const migrationName = /^(\d{10,14})_[a-z0-9_.-]+\.sql$/i;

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
  return outer.some((token, index) => {
    const word = keyword(token);
    if (outer[index - 1]?.value === '.') return false;
    if (index > 2 && ['drop', 'rename'].includes(word)) {
      return word !== 'drop' || keyword(outer[index + 1]) !== 'not';
    }
    if (domain && index > 2) {
      const action = outer.slice(index, index + 3).map(keyword).join(' ');
      if (/^(?:set not null\b|add (?:constraint|check)\b)/.test(action)) return true;
    }
    if (index < 3 || word !== 'alter') return false;
    const column = index + (['column', 'attribute'].includes(keyword(outer[index + 1])) ? 2 : 1);
    const action = outer.slice(column + 1, column + 4).map(keyword).join(' ');
    // Without the old column definition, a type change cannot be proved to widen it.
    return /^(?:type\b|set (?:data type|not null)\b)/.test(action);
  });
}

function statementRisk(tokens, inBlock) {
  for (const [index, token] of tokens.entries()) {
    const word = keyword(token);
    if (word === 'delete' && keyword(tokens[index + 1]) === 'from' && !narrowsDelete(tokens.slice(index + 2))) {
      return 'unscoped delete';
    }
    if (index > 0 && (!inBlock || !['begin', 'then', 'else', 'loop'].includes(keyword(tokens[index - 1])))) continue;
    if (['drop', 'truncate', 'rename'].includes(word) || word === 'alter' && destructiveAlter(tokens.slice(index))) {
      return 'destructive schema change';
    }
    if (inBlock && word === 'execute') {
      const expression = tokens.slice(index + 1);
      const template = keyword(expression[0]) === 'format' && expression[1]?.value === '(';
      const literal = template ? expression[2] : expression.length === 1 && expression[0];
      const sql = literal?.literal ?? literal?.body;
      if (sql === undefined || template && !/^(?:[^%]|%[%ILil])*$/.test(sql)) return 'dynamic SQL could not be screened';
      const risk = sqlRisk(template ? sql.replace(/%([%ILil])/g, (_, code) => code === '%' ? '%' : 'placeholder') : sql);
      if (risk) return risk;
    }
  }
  return '';
}

function sqlRisk(sql, inBlock = false) {
  const lexed = lexSqlForIsolation(sql);
  if (lexed.errors.length || lexed.metaCommands.length) return 'SQL could not be screened';
  for (const { tokens } of splitTopLevelSqlStatements(lexed)) {
    const risk = statementRisk(tokens, inBlock);
    if (risk) return risk;
    if (!inBlock && keyword(tokens[0]) === 'do') {
      const body = tokens.find(token => ['dollar_body', 'string'].includes(token.type));
      if (!body) return 'SQL block could not be screened';
      const blockRisk = sqlRisk(body.body ?? body.literal, true);
      if (blockRisk) return blockRisk;
    }
  }
  return '';
}

function pendingRisks(directory, appliedRevision) {
  if (!/^\d{10,14}$/.test(appliedRevision)) throw new Error('Invalid applied migration revision');
  const risks = [];
  const versions = new Set();
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const name = entry.name;
    if (!/\.sql$/i.test(name)) continue;
    const match = migrationName.exec(name);
    if (!entry.isFile() || !match || versions.has(match[1])) throw new Error('Invalid migration inventory');
    const revision = match[1];
    versions.add(revision);
    if (revision <= appliedRevision) continue;
    const sql = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(join(directory, name)));
    const risk = sqlRisk(sql);
    if (risk) risks.push(`${name} (${risk})`);
  }
  return risks.sort();
}

if (require.main === module) {
  let reasons;
  try {
    reasons = pendingRisks('supabase/migrations', process.env.APPLIED_MIGRATION_REVISION);
  } catch {
    reasons = ['The linked migration history or local migration inventory could not be verified.'];
  }
  if (reasons.length) {
    const lines = reasons.map(reason => `- ${reason}`);
    const summary = ['## Deployment held by the pending migration screen', '', ...lines, ''].join('\n');
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
    process.exitCode = 1;
  }
}

module.exports = { pendingRisks, sqlRisk };
