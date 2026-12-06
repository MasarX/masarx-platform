'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { findMatchingCloseParen, lexSqlForIsolation, splitTopLevelSqlStatements } = require('./sql-lexer.cjs');

const word = (token, value) => token?.type === 'identifier' && token.value === value;
const symbol = (token, value) => token?.type === 'symbol' && token.value === value;
const identifier = token => token?.identifier ?? (token?.type === 'identifier' ? token.value : null);
const literal = token => token?.type === 'dollar_body' || token?.type === 'string';
const routineKindIndex = tokens => word(tokens[1], 'or') && word(tokens[2], 'replace') ? 3 : 1;
const modes = new Set(['in', 'out', 'inout', 'variadic']);
const typeAliases = new Map(Object.entries({
  int: 'int4', integer: 'int4', smallint: 'int2', bigint: 'int8',
  boolean: 'bool', dec: 'numeric', decimal: 'numeric', real: 'float4', 'double precision': 'float8',
  char: 'bpchar', character: 'bpchar', 'character varying': 'varchar', 'char varying': 'varchar',
  'bit varying': 'varbit', 'time with time zone': 'timetz', 'timestamp with time zone': 'timestamptz',
  'time without time zone': 'time', 'timestamp without time zone': 'timestamp',
  'national char': 'bpchar', 'national character': 'bpchar', nchar: 'bpchar',
  'national char varying': 'varchar', 'national character varying': 'varchar', 'nchar varying': 'varchar',
}));
const displayIdentifier = name => /^[a-z_][a-z_0-9$]*$/.test(name) ? name : '"' + name.replaceAll('"', '""') + '"';

function parameterType(tokens) {
  let mode = tokens[0]?.type === 'identifier' && modes.has(tokens[0].value) ? tokens.shift().value : null;
  if (!mode && tokens[1]?.type === 'identifier' && modes.has(tokens[1].value)) {
    mode = tokens[1].value;
    tokens.splice(1, 1);
  }
  if (mode === 'out' || !tokens.length) return null;
  let array = false;
  let precision;
  const names = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (word(token, 'default') || symbol(token, '=')) break;
    if (symbol(token, '(')) {
      precision = Number(tokens[i + 1]?.value);
      i = findMatchingCloseParen(tokens, i);
      if (i < 0) return null;
      continue;
    }
    if (symbol(token, '[') || word(token, 'array')) {
      array = true;
      break;
    }
    names.push(token);
  }
  const interval = names[0]?.value === 'interval' &&
    names.slice(1).every(token => /^(year|month|day|hour|minute|second|to)$/.test(token.value));
  const multiword = names.every(token => token.type === 'identifier') && typeAliases.has(names.map(token => token.value).join(' '));
  if (names.length > 1 && identifier(names[0]) !== null && identifier(names[1]) !== null && !multiword && !interval) {
    names.shift();
  }
  if (word(names[0], 'interval') && names[1]?.type === 'identifier') names.length = 1;
  const qualified = symbol(names[1], '.');
  const builtin = qualified && identifier(names[0]) === 'pg_catalog';
  const type = builtin ? names.slice(2) : names;
  const typeName = type.map(token => {
    const name = identifier(token);
    return name === null ? token.value : displayIdentifier(name);
  }).join(' ').replaceAll(' . ', '.').replaceAll(' % ', '%');
  let canonical = typeName;
  if (!qualified && type.every(token => token.type === 'identifier')) {
    canonical = typeAliases.get(typeName) ?? typeName;
    if (typeName === 'float') canonical = precision <= 24 ? 'float4' : 'float8';
  }
  return canonical + (array ? '[]' : '');
}

function inputTypes(tokens) {
  const types = [];
  let nesting = 0;
  let start = 0;
  for (let i = 0; i <= tokens.length; i++) {
    const value = tokens[i]?.type === 'symbol' ? tokens[i].value : null;
    if (value === '(' || value === '[') nesting++;
    if (value === ')' || value === ']') nesting--;
    if (i !== tokens.length && (value !== ',' || nesting)) continue;
    const type = parameterType(tokens.slice(start, i));
    if (type) types.push(type);
    start = i + 1;
  }
  return types;
}

function bodyStatements(tokens, sql) {
  return splitTopLevelSqlStatements({ tokens }).map(statement => JSON.stringify(statement.tokens.map(token => {
    if (token.type === 'string') {
      return token.escaped ? ['escaped string', sql.slice(token.start, token.end)] : ['string', token.literal];
    }
    if (token.type === 'dollar_body') return ['string', token.body];
    return [token.type, token.identifier ?? token.value];
  })));
}

function routineBodyStart(tokens, start) {
  let depth = 0;
  for (let i = start; i < tokens.length; i++) {
    const token = tokens[i];
    const next = tokens[i + 1];
    if (symbol(token, '(')) depth++;
    if (symbol(token, ')')) depth--;
    if (depth) continue;
    if ((word(token, 'as') && literal(next)) || word(token, 'return') ||
        (word(token, 'begin') && word(next, 'atomic'))) return i;
  }
  return -1;
}

function opensNestedAtomicBody(tokens) {
  if (!word(tokens[0], 'create')) return false;
  const kind = routineKindIndex(tokens);
  if (!word(tokens[kind], 'function') && !word(tokens[kind], 'procedure')) return false;
  const start = routineBodyStart(tokens, kind + 1);
  return word(tokens[start], 'begin') && !word(tokens[start + 2], 'end');
}

function functionDefinitions(sql, wanted) {
  if (!/\bfunction\b/i.test(sql)) return [];
  const lexed = lexSqlForIsolation(sql);
  const comments = new Set(lexed.regions.filter(region => region.type === 'line_comment').map(region => region.start));
  const statements = splitTopLevelSqlStatements(lexed);
  const definitions = [];
  for (let i = 0; i < statements.length; i++) {
    const { tokens, start } = statements[i];
    if (!word(tokens[0], 'create')) continue;
    const kind = routineKindIndex(tokens);
    if (!word(tokens[kind], 'function')) continue;
    const qualified = symbol(tokens[kind + 2], '.');
    const schema = qualified ? identifier(tokens[kind + 1]) : 'public';
    const name = identifier(tokens[kind + (qualified ? 3 : 1)]);
    const open = kind + (qualified ? 4 : 2);
    if (schema === null || name === null || !symbol(tokens[open], '(')) continue;
    const close = findMatchingCloseParen(tokens, open);
    if (close < 0) continue;

    const types = inputTypes(tokens.slice(open + 1, close));
    const signature = `${displayIdentifier(schema)}.${displayIdentifier(name)}(${types.join(', ')})`;
    const include = !wanted || wanted.has(signature);
    let body = null;
    const bodyAt = routineBodyStart(tokens, close + 1);
    const bodyToken = tokens[bodyAt];
    if (word(bodyToken, 'begin')) {
      if (include) body = [];
      let part = tokens.slice(bodyAt + 2);
      let nested = 0;
      for (;;) {
        // CASE expressions end inside their statement. A block's END begins
        // a new part, or follows BEGIN ATOMIC immediately for an empty body.
        if (word(part[0], 'end')) {
          if (nested === 0) break;
          nested--;
        } else if (opensNestedAtomicBody(part)) {
          nested++;
        }
        if (include) body.push(...bodyStatements(part, sql));
        if (i + 1 === statements.length) break;
        part = statements[++i].tokens;
      }
    } else if (include && word(bodyToken, 'return')) {
      body = bodyStatements(tokens.slice(bodyAt), sql);
    } else if (include && word(bodyToken, 'as')) {
      const value = tokens[bodyAt + 1];
      // Retain escaped and concatenated literals exactly. Their decoding is
      // unnecessary for recognizing an unchanged body.
      if (value.escaped || tokens[bodyAt + 2]?.type === 'string' || symbol(tokens[bodyAt + 2], ',')) {
        const literals = [value];
        for (let k = bodyAt + 2; k < tokens.length; k++) {
          if (symbol(tokens[k], ',')) continue;
          if (!literal(tokens[k])) break;
          literals.push(tokens[k]);
        }
        body = literals.map(part => JSON.stringify(sql.slice(part.start, part.end)));
      } else {
        const source = value.body ?? value.literal;
        body = bodyStatements(lexSqlForIsolation(source).tokens, source);
      }
    }
    if (!include) continue;
    const before = sql.slice(0, start).trimEnd();
    const commentStart = before.lastIndexOf('\n') + 1;
    const line = before.slice(commentStart);
    const indentation = line.search(/\S/);
    const directive = comments.has(commentStart + indentation)
      ? /^-- reconcile-function: (\d+_[a-zA-Z0-9_.-]+\.sql)$/.exec(line.trim())?.[1]
      : undefined;
    definitions.push({ signature, body, directive });
  }
  return definitions;
}

function containsInOrder(source, expected) {
  let next = 0;
  for (const statement of source) {
    if (statement === expected[next]) next++;
  }
  return next === expected.length;
}

function preservesBody(previous, current, proposed) {
  if (!current || !proposed) return false;
  const content = fragments => fragments.length ? fragments.join('\n') + '\n' : '';
  const currentBody = content(current);
  const proposedBody = content(proposed);
  if (currentBody === proposedBody) return true;
  // An insertion-only change is preserved when every statement of the target
  // still appears in order. Use the three-way check for deletions or rewrites.
  if ((!previous || containsInOrder(current, previous)) && containsInOrder(proposed, current)) return true;
  if (!previous) return false;
  const previousBody = content(previous);
  if (currentBody === previousBody) return true;
  // A clean three-way merge that leaves the proposal intact proves it already
  // includes the target's statement-level edits, including deletions and moves.
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'migration-function-'));
  try {
    const files = [proposedBody, previousBody, currentBody].map((body, index) => {
      const file = path.join(directory, String(index));
      fs.writeFileSync(file, body);
      return file;
    });
    const merged = spawnSync('git', ['merge-file', '-p', ...files], {
      encoding: 'utf8', timeout: 5000, maxBuffer: 32 * 1024 * 1024,
    });
    return merged.status === 0 && merged.stdout === proposedBody;
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

module.exports = { functionDefinitions, preservesBody };
