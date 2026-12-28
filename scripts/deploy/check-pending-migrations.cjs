const { createHash } = require('node:crypto');
const { appendFileSync, readdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const Ajv = require('ajv/dist/2020').default;
const addFormats = require('ajv-formats');
const { findMatchingCloseParen, lexSqlForIsolation, splitTopLevelSqlStatements } = require('../ops/pr-validation-focused-isolation');
const {
  MAX_SQL_NESTING_DEPTH, SQL_NESTING_LIMIT_REASON, staticExecuteSql, trackMigrationRoutines,
} = require('../ops/ci/migration-routines');
const approvalSchema = require('../../config/deploy/destructive-migrations.schema.json');

const keyword = token => token?.type === 'identifier' ? token.value : '';
const identifier = token => token?.type === 'quoted_identifier' ? token.identifier : keyword(token);
const symbol = token => token?.type === 'symbol' ? token.value : '';
const addedConstraintKinds = new Set(['constraint', 'check', 'foreign', 'primary', 'unique', 'exclude']);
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

function qualifiedNameEnd(tokens, start) {
  if (!identifier(tokens[start])) return start;
  let end = start + 1;
  while (symbol(tokens[end]) === '.' && identifier(tokens[end + 1])) end += 2;
  return end;
}

function alterTableActions(tokens) {
  let start = 2;
  if (keyword(tokens[start]) === 'if' && keyword(tokens[start + 1]) === 'exists') start += 2;
  const only = keyword(tokens[start]) === 'only';
  if (only) start++;
  const wrapped = only && symbol(tokens[start]) === '(';
  if (wrapped) start++;
  let end = qualifiedNameEnd(tokens, start);
  if (start === end) return [];
  if (wrapped) {
    if (symbol(tokens[end]) !== ')') return [];
    end++;
  }
  if (!only && symbol(tokens[end]) === '*') end++;

  const actions = [];
  const closes = [];
  start = end;
  for (; end < tokens.length; end++) {
    const value = symbol(tokens[end]);
    if (value === '(' || value === '[') closes.push(value === '(' ? ')' : ']');
    if ((value === ')' || value === ']') && closes.pop() !== value) return [];
    if (value === ',' && closes.length === 0) {
      if (start === end) return [];
      actions.push(tokens.slice(start, end));
      start = end + 1;
    }
  }
  if (closes.length || start === end) return [];
  actions.push(tokens.slice(start));
  return actions;
}

function addedColumns(actions) {
  const columns = new Set();
  const excluded = new Set();
  for (const action of actions) {
    const next = keyword(action[1]);
    if (keyword(action[0]) !== 'add' || addedConstraintKinds.has(next)) continue;
    let index = next === 'column' ? 2 : 1;
    const ifNotExists = keyword(action[index]) === 'if';
    if (ifNotExists) {
      if (keyword(action[index + 1]) !== 'not' || keyword(action[index + 2]) !== 'exists') continue;
      index += 3;
    }
    const name = identifier(action[index]);
    if (name && identifier(action[index + 1])) {
      const generated = tokensAtLevel(action.slice(index + 1)).some(token => keyword(token) === 'generated');
      (ifNotExists || generated ? excluded : columns).add(name);
    }
  }
  // A conditional addition can run first and leave a pre-existing column in place.
  // A generated expression can read pre-existing columns.
  for (const name of excluded) columns.delete(name);
  return columns;
}

const checkOperators = new Set((
  '= <> != < > <= >= + - * / % ^ & | # << >> || ~ ~* !~ !~* ' +
  '-> ->> #> #>> @> <@ ? ?| ?& #- && @? @@'
).split(' '));
const queryWords = new Set(['select', 'table', 'values', 'do', 'exists', 'insert', 'update', 'delete']);

function startsUnicodeQuote(tokens, index) {
  const prefix = tokens[index];
  if (keyword(prefix) !== 'u') return false;
  const ampersand = tokens[index + 1];
  const quoted = tokens[index + 2];
  // PostgreSQL reads adjacent U& plus a quote as one token.
  return symbol(ampersand) === '&' && ['quoted_identifier', 'string'].includes(quoted?.type) &&
    prefix.end === ampersand.start && ampersand.end === quoted.start;
}

// Parse the expression forms we can screen without a catalog. SQL words such as
// "time" can be column names, so syntax consumes them only in its own context.
function checkUsesAddedColumns(tokens, columns) {
  if (tokens.some((token, index) => queryWords.has(keyword(token)) || startsUnicodeQuote(tokens, index))) return false;
  let index = 0;
  let referencesColumn = false;
  const word = () => keyword(tokens[index]);
  const takeWords = (...words) => {
    if (!words.every((value, offset) => keyword(tokens[index + offset]) === value)) return false;
    index += words.length;
    return true;
  };
  const takeSymbol = value => {
    if (symbol(tokens[index]) !== value) return false;
    index++;
    return true;
  };
  const takePair = (left, right) => {
    if (symbol(tokens[index]) !== left || symbol(tokens[index + 1]) !== right ||
        tokens[index].end !== tokens[index + 1].start) return false;
    index += 2;
    return true;
  };

  function takeType() {
    const name = word();
    const end = qualifiedNameEnd(tokens, index);
    if (end === index) return false;
    const unqualified = end === index + 1;
    index = end;
    if (unqualified && name === 'double' && !takeWords('precision')) return false;
    if (unqualified && ['bit', 'char', 'character', 'varchar', 'national', 'nchar'].includes(name)) {
      if (name === 'national' && !takeWords('character') && !takeWords('char')) return false;
      takeWords('varying');
    }
    if (takeSymbol('(')) {
      do {
        if (tokens[index]?.type !== 'number' || !/^\d+$/.test(tokens[index++].value)) return false;
      } while (takeSymbol(','));
      if (!takeSymbol(')')) return false;
    }
    if (unqualified && ['time', 'timestamp'].includes(name)) {
      takeWords('with', 'time', 'zone') || takeWords('without', 'time', 'zone');
    }
    takeWords('array');
    while (takeSymbol('[')) {
      if (tokens[index]?.type === 'number' && /^\d+$/.test(tokens[index].value)) index++;
      if (!takeSymbol(']')) return false;
    }
    return true;
  }

  function expressionList(depth, close) {
    do {
      if (!expression(depth)) return false;
    } while (takeSymbol(','));
    return takeSymbol(close);
  }

  function call(name, depth) {
    if (name === 'cast') return expression(depth) && takeWords('as') && takeType() && takeSymbol(')');
    if (name === 'extract') {
      if (!identifier(tokens[index]) && tokens[index]?.type !== 'string') return false;
      index++;
      return takeWords('from') && expression(depth) && takeSymbol(')');
    }
    if (name === 'position') {
      return expression(depth, 'in') && takeWords('in') && expression(depth) && takeSymbol(')');
    }
    if (name === 'trim') {
      if (['both', 'leading', 'trailing'].includes(word())) index++;
      if (takeWords('from')) return expressionList(depth, ')');
    }
    if (name === 'substring' || name === 'trim' || name === 'overlay') {
      if (!expression(depth)) return false;
      if (name === 'overlay' && takeWords('placing') && !expression(depth)) return false;
      if (takeWords('from') && !expression(depth)) return false;
      if (name !== 'trim' && takeWords('for') && !expression(depth)) return false;
      if (name === 'substring' && takeWords('from') && !expression(depth)) return false;
      return takeSymbol(',') ? expressionList(depth, ')') : takeSymbol(')');
    }
    takeWords('distinct') || takeWords('all');
    return expressionList(depth, ')');
  }

  function takeNumber() {
    const start = index;
    const leadingDot = symbol(tokens[index]) === '.' && tokens[index].end === tokens[index + 1]?.start;
    if (leadingDot) index++;
    const number = tokens[index];
    if (number?.type !== 'number' || !/^\d+(?:\.\d*)?$/.test(number.value) ||
        (leadingDot && number.value.includes('.'))) {
      index = start;
      return false;
    }
    index++;
    if (tokens[index]?.start === number.end && /^e(?:\d+)?$/.test(word())) {
      const exponent = tokens[index++];
      if (exponent.value === 'e') {
        if (tokens[index]?.start !== exponent.end || (!takeSymbol('+') && !takeSymbol('-')) ||
            tokens[index]?.start !== tokens[index - 1].end || tokens[index]?.type !== 'number' ||
            !/^\d+$/.test(tokens[index++].value)) return false;
      }
    }
    return true;
  }

  function operand(depth) {
    if (depth > MAX_SQL_NESTING_DEPTH) return false;
    while (takeWords('not') || takeSymbol('+') || takeSymbol('-') || takeSymbol('~')) {
      // Prefix operators apply to the next operand.
    }
    if (takeSymbol('(')) return expressionList(depth + 1, ')');
    if (takeWords('array')) return takeSymbol('[') && (takeSymbol(']') || expressionList(depth + 1, ']'));
    if (takeWords('case')) {
      if (word() !== 'when' && !expression(depth + 1)) return false;
      if (word() !== 'when') return false;
      while (takeWords('when')) {
        if (!expression(depth + 1) || !takeWords('then') || !expression(depth + 1)) return false;
      }
      return (!takeWords('else') || expression(depth + 1)) && takeWords('end');
    }
    if (['string', 'dollar_body'].includes(tokens[index]?.type)) {
      index++;
      return true;
    }
    if (tokens[index]?.type === 'number' || symbol(tokens[index]) === '.') return takeNumber();
    if (takeWords('true') || takeWords('false') || takeWords('null')) return true;

    const name = identifier(tokens[index]);
    const syntax = word();
    if (!name || syntax === 'with') return false;
    index++;
    // Bare names are column references. Only unqualified calls with checked arguments can pass.
    if (takeSymbol('(')) return call(syntax, depth + 1);
    if (!columns.has(name)) return false;
    referencesColumn = true;
    return true;
  }

  function takeOperator() {
    const start = index;
    let value = '';
    while (/^[+\-*/%<>=!~^&|#@?]$/.test(symbol(tokens[index])) &&
           (index === start || tokens[index].start === tokens[index - 1].end)) {
      value += tokens[index++].value;
    }
    if (!/[~!@#%^&|?]/.test(value)) {
      // PostgreSQL separates a trailing sign from operators such as >= or *.
      while (value.length > 1 && /[+-]$/.test(value)) {
        value = value.slice(0, -1);
        index--;
      }
    }
    if (checkOperators.has(value)) return true;
    index = start;
    return false;
  }

  function expression(depth, stop = null) {
    if (!operand(depth)) return false;
    while (word() !== stop) {
      if (takePair(':', ':')) {
        if (!takeType()) return false;
      } else if (takeWords('collate')) {
        const end = qualifiedNameEnd(tokens, index);
        if (end === index) return false;
        index = end;
      } else if (takeSymbol('[')) {
        if (!expression(depth + 1) || !takeSymbol(']')) return false;
      } else if (takeWords('is')) {
        takeWords('not');
        if (takeWords('distinct', 'from')) {
          if (!operand(depth)) return false;
        } else if (!['null', 'true', 'false', 'unknown'].includes(word())) {
          return false;
        } else {
          index++;
        }
      } else if (takeWords('isnull') || takeWords('notnull')) {
        continue;
      } else if (takeWords('at', 'time', 'zone')) {
        if (!operand(depth)) return false;
      } else if (takeWords('and') || takeWords('or') || takeOperator()) {
        if (takeWords('any') || takeWords('some') || takeWords('all')) {
          if (!takeSymbol('(') || !expression(depth + 1) || !takeSymbol(')')) return false;
        } else if (!operand(depth)) {
          return false;
        }
      } else {
        const negated = takeWords('not');
        if (takeWords('in')) {
          if (!takeSymbol('(') || !expressionList(depth + 1, ')')) return false;
        } else if (takeWords('between')) {
          takeWords('symmetric') || takeWords('asymmetric');
          if (!expression(depth + 1, 'and') || !takeWords('and') || !operand(depth)) return false;
        } else if (takeWords('like') || takeWords('ilike') || takeWords('similar', 'to')) {
          if (!operand(depth) || (takeWords('escape') && !operand(depth))) return false;
        } else {
          return !negated;
        }
      }
    }
    return true;
  }

  return expression(0) && index === tokens.length && referencesColumn;
}

function checkOnAddedColumns(action, columns) {
  if (keyword(action[0]) !== 'add') return false;
  let check = 1;
  if (keyword(action[1]) === 'constraint') {
    if (!identifier(action[2])) return false;
    check = 3;
  }
  const open = check + 1;
  if (keyword(action[check]) !== 'check' || symbol(action[open]) !== '(') return false;
  const close = findMatchingCloseParen(action, open);
  if (close < 0) return false;
  let end = close + 1;
  if (keyword(action[end]) === 'no' && keyword(action[end + 1]) === 'inherit') end += 2;
  if (keyword(action[end]) === 'not' && keyword(action[end + 1]) === 'valid') end += 2;
  return end === action.length && checkUsesAddedColumns(action.slice(open + 1, close), columns);
}

// The previous release keeps writing rows during a rollout or rollback and does not know the new column.
function addsRequiredColumn(action) {
  if (keyword(action[0]) !== 'add' || addedConstraintKinds.has(keyword(action[1]))) return false;
  const outer = tokensAtLevel(action).map(keyword);
  const required = outer.some((word, index) =>
    word === 'not' && outer[index + 1] === 'null' || word === 'primary' && outer[index + 1] === 'key');
  return required && !outer.some(word => ['default', 'generated'].includes(word) || /^(?:small|big)?serial[248]?$/.test(word));
}

// Turning row security off exposes every tenant's rows; detaching a partition takes its rows out of the table.
function weakensTable(action) {
  const words = action.map(keyword).join(' ');
  return /^(?:disable|no force) row level security$/.test(words) || words.startsWith('detach partition ');
}

function destructiveAlter(tokens) {
  const outer = tokensAtLevel(tokens);
  const domain = keyword(outer[1]) === 'domain';
  const table = keyword(outer[1]) === 'table';
  if (table && alterTableActions(tokens).some(action => addsRequiredColumn(action) || weakensTable(action))) return true;
  let exemptChecks;
  return outer.some((token, index) => {
    const word = keyword(token);
    if (index < 3 || symbol(outer[index - 1]) === '.') return false;
    if (['drop', 'rename'].includes(word)) {
      return word !== 'drop' || keyword(outer[index + 1]) !== 'not';
    }
    const next = keyword(outer[index + 1]);
    if (word === 'set' && next === 'schema') return true;
    if (domain && word === 'set' && next === 'not' && keyword(outer[index + 2]) === 'null') return true;
    if (word === 'add' && (table || domain) && addedConstraintKinds.has(next)) {
      if (domain || !['check', 'constraint'].includes(next)) return true;
      if (!exemptChecks) {
        const actions = alterTableActions(tokens);
        const columns = addedColumns(actions);
        exemptChecks = new Set();
        if (columns.size) {
          for (const action of actions) {
            if (checkOnAddedColumns(action, columns)) exemptChecks.add(action[0]);
          }
        }
      }
      return !exemptChecks.has(token);
    }
    if (word !== 'alter') return false;
    const column = index + (['column', 'attribute'].includes(keyword(outer[index + 1])) ? 2 : 1);
    const action = outer.slice(column + 1, column + 4).map(keyword).join(' ');
    // Without the old column definition, a type change cannot be proved to widen it.
    return /^(?:type\b|set (?:data type|not null)\b)/.test(action);
  });
}

function statementRisk(tokens, inBlock, inRoutine = false, depth = 0) {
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
      const query = staticExecuteSql(tokens.slice(index + 1));
      if (!query) return 'dynamic SQL could not be screened';
      const risk = lexedRisk(lexSqlForIsolation(query.sql), false, depth + 1);
      if (risk) return risk;
    }
  }
  return '';
}

function lexedRisk(lexed, inBlock = false, depth = 0) {
  if (depth > MAX_SQL_NESTING_DEPTH) return SQL_NESTING_LIMIT_REASON;
  if (lexed.errors.length || lexed.metaCommands.length) return 'SQL could not be screened';
  for (const { tokens } of splitTopLevelSqlStatements(lexed)) {
    const risk = statementRisk(tokens, inBlock, false, depth);
    if (risk) return risk;
    if (!inBlock && keyword(tokens[0]) === 'do') {
      const body = tokens.find(token => ['dollar_body', 'string'].includes(token.type));
      if (!body) return 'SQL block could not be screened';
      const blockRisk = lexedRisk(lexSqlForIsolation(body.body ?? body.literal), true, depth + 1);
      if (blockRisk) return blockRisk;
    }
  }
  return '';
}

function sqlRisk(sql) {
  const lexed = lexSqlForIsolation(sql);
  const risk = lexedRisk(lexed);
  if (risk) return risk === SQL_NESTING_LIMIT_REASON ? `same-file routine: ${risk}` : risk;

  const { routines, limitLine } = trackMigrationRoutines(lexed);
  if (limitLine) return `same-file routine: ${SQL_NESTING_LIMIT_REASON}`;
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
