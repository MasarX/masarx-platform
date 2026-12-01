#!/usr/bin/env node
/* eslint-disable no-console */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { resolveBaseRef } = require('./changed-migrations-regex');
const { listAllActiveMigrations, listChangedActiveMigrations } = require('./migration-fixture-guard');
const { calledFunctions, lexSqlForIsolation, splitTopLevelSqlStatements } = require('../pr-validation-focused-isolation');
const policy = require('../../../config/ci/supabase-managed-grants.json');

function withoutComments(source) {
  let result = ''; let index = 0; let quoted = false; let block = 0;
  while (index < source.length) {
    const pair = source.slice(index, index + 2);
    if (block) {
      if (pair === '/*') { block += 1; result += '  '; index += 2; }
      else if (pair === '*/') { block -= 1; result += '  '; index += 2; }
      else { result += source[index] === '\n' ? '\n' : ' '; index += 1; }
    } else if (quoted) {
      result += source[index++];
      if (source[index - 1] === "'") {
        if (source[index] === "'") { result += source[index++]; }
        else quoted = false;
      }
    } else if (pair === '--') {
      while (index < source.length && source[index] !== '\n') { result += ' '; index += 1; }
    } else if (pair === '/*') { block = 1; result += '  '; index += 2; }
    else { quoted = source[index] === "'"; result += source[index++]; }
  }
  if (block) throw new Error('Unterminated SQL block comment');
  return result;
}

function findManagedMutations(source, rules = policy) {
  const sql = withoutComments(source).replace(/''/g, "'");
  const schemaNames = rules.managed_schemas.join('|');
  const managedSchema = new RegExp(`(?:^|[^a-z_0-9])"?(${schemaNames})"?\\s*\\.`, 'i');
  const managedNamespace = new RegExp(`\\b(?:SCHEMA|SCHEMAS)\\s+[^;]*?\\b"?(${schemaNames})"?(?=[^a-z_0-9]|$)`, 'i');
  const managedRole = /^(?:supabase_[a-z_0-9]+|pgsodium_[a-z_0-9]+|authenticator)$/i;
  const findings = []; const seen = new Set();
  function add(match, target, kind) {
    const cleaned = target.replace(/\([^)]*\)/g, ' ');
    const dynamic = /%(?:\d+\$)?[sIL]|\|\||\$\d+/.test(cleaned);
    const namespace = kind === 'namespace' && new RegExp(`(?:^|[^a-z_0-9])"?(${schemaNames})"?(?=[^a-z_0-9]|$)`, 'i').test(cleaned);
    if (!dynamic && !namespace && !managedSchema.test(cleaned) && kind !== 'managed-role' && kind !== 'managed-extension') return;
    const line = sql.slice(0, match.index).split('\n').length;
    const key = `${line}:${match[0]}`;
    if (!seen.has(key)) { seen.add(key); findings.push({ line, kind: dynamic ? 'unresolved-dynamic-target' : kind, statement: match[0].replace(/\s+/g, ' ').trim() }); }
  }
  for (const match of sql.matchAll(/\b(?:GRANT|REVOKE)\b[^;]*?\bON\s+([^;]*?)\s+(?:TO|FROM)\b/gi)) {
    add(match, match[1], /\bSCHEMAS?\b/i.test(match[1]) ? 'namespace' : 'object');
  }
  const object = /\b(?:CREATE\s+(?:OR\s+REPLACE\s+)?(?:UNIQUE\s+|UNLOGGED\s+|TEMP(?:ORARY)?\s+)?|ALTER\s+|DROP\s+|COMMENT\s+ON\s+)(FUNCTION|PROCEDURE|ROUTINE|TABLE|VIEW|MATERIALIZED\s+VIEW|SEQUENCE|COLUMN|INDEX|TYPE|DOMAIN|SCHEMA|EXTENSION)\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?(?:ONLY\s+)?((?:"[^"]+"|[a-z_][a-z_0-9]*|%(?:\d+\$)?[sIL])(?:\s*\.\s*(?:"[^"]+"|[a-z_][a-z_0-9]*|%(?:\d+\$)?[sIL]))*)/gi;
  for (const match of sql.matchAll(object)) {
    const kind = match[1].toUpperCase();
    if (kind === 'EXTENSION' && rules.managed_extensions.includes(match[2].replace(/"/g, '').toLowerCase())) add(match, match[2], 'managed-extension');
    else add(match, match[2], kind === 'SCHEMA' ? 'namespace' : 'object');
  }
  for (const match of sql.matchAll(/\b(?:CREATE|ALTER)\s+(?:CONSTRAINT\s+)?(?:POLICY|TRIGGER|RULE)\b[^;]*?\bON\s+([^\s;]+)/gi)) add(match, match[1], 'object');
  for (const match of sql.matchAll(/\bCREATE\s+(?:UNIQUE\s+)?INDEX\b[^;]*?\bON\s+(?:ONLY\s+)?([^\s;]+)/gi)) add(match, match[1], 'object');
  for (const match of sql.matchAll(/\bALTER\s+DEFAULT\s+PRIVILEGES\b[^;]*/gi)) {
    if (managedNamespace.test(match[0]) || /%(?:\d+\$)?[sIL]|\|\|/.test(match[0]) || /\bFOR\s+(?:ROLE|USER)\s+"?(?:supabase_\w+|pgsodium_\w+|authenticator)\b/i.test(match[0])) add(match, match[0], 'managed-role');
  }
  for (const match of sql.matchAll(/\b(?:OWNER\s+TO|AUTHORIZATION|SET\s+(?:LOCAL\s+)?ROLE|(?:CREATE|ALTER|DROP)\s+(?:ROLE|USER)|COMMENT\s+ON\s+ROLE|GRANT|REVOKE)\s+"?([a-z_][a-z_0-9]*)"?(?=\s|;|$)/gi)) {
    if (managedRole.test(match[1])) add(match, match[1], 'managed-role');
  }
  // Role lists can contain a managed role after an ordinary first role.
  for (const match of sql.matchAll(/\b(?:GRANT|REVOKE)\s+([^;]*?)\s+(?:TO|FROM)\b/gi)) {
    if (!/\bON\b/i.test(match[1]) && /\b(?:supabase_\w+|pgsodium_\w+|authenticator)\b/i.test(match[1])) add(match, match[1], 'managed-role');
  }
  for (const match of sql.matchAll(/\bALTER\s+DEFAULT\s+PRIVILEGES\s+FOR\s+(?:ROLE|USER)\s+([^;]*?)(?=\bIN\s+SCHEMA\b|\bGRANT\b|\bREVOKE\b|;)/gi)) {
    if (/\b(?:supabase_\w+|pgsodium_\w+|authenticator)\b/i.test(match[1])) add(match, match[1], 'managed-role');
  }
  return findings;
}

function scanFile(filePath, source, rules = policy) {
  const normalized = source.replace(/\r\n/g, '\n');
  const digest = crypto.createHash('sha256').update(normalized).digest('hex');
  const findings = findManagedMutations(normalized, rules);
  const exception = rules.allowlist.find(entry => entry.file === filePath && entry.sha256 === digest && entry.reason?.trim());
  const baseline = rules.baseline.files[filePath];
  return { file: filePath, findings, allowed: findings.length === 0 || digest === baseline || Boolean(exception), reason: digest === baseline ? rules.baseline.reason : exception?.reason || '' };
}

const catalogDefinitionRelations = new Set([
  'pg_proc', 'pg_attrdef', 'pg_constraint', 'pg_index', 'pg_trigger', 'pg_rewrite', 'pg_policy',
  'pg_views', 'pg_matviews', 'pg_indexes', 'pg_rules', 'pg_policies',
  // Definition columns catch information_schema reads made unqualified through search_path.
  'routine_definition', 'view_definition',
]);
const executePrefixes = new Set(['begin', 'then', 'else', 'loop', 'in', 'for', 'query']);
const executeClauses = new Set(['into', 'using', 'loop']);
const isLiteral = token => token?.type === 'string' || token?.type === 'dollar_body';
const isWord = (token, word) => token?.type === 'identifier' && token.value === word;
const isPlpgsql = token => (token?.literal ?? token?.value) === 'plpgsql';

// The LANGUAGE clause sits outside parentheses; a parameter or result column may be named language.
function languageIndex(tokens) {
  let depth = 0;
  return tokens.findIndex(token => {
    if (token.value === '(') depth += 1;
    else if (token.value === ')') depth -= 1;
    return depth === 0 && isWord(token, 'language');
  });
}

function readsCatalogDefinition(token, index, tokens) {
  if (token.type !== 'identifier' && token.type !== 'quoted_identifier') return false;
  const next = tokens[index + 1]?.value;
  if (/^pg_get_(?:[a-z_]+def(?:_[a-z_]+)?|expr|function_sqlbody)$/.test(token.value)) return next === '(';
  return catalogDefinitionRelations.has(token.value) || (token.value === 'information_schema' && next === '.');
}

function addCatalogExecuteLines(body, lexedBody, lines) {
  if (!lexedBody.tokens.some(readsCatalogDefinition)) return;
  // A computed query can use a catalog value indirectly through local variables or records.
  for (const { tokens } of splitTopLevelSqlStatements(lexedBody)) {
    for (const [index, token] of tokens.entries()) {
      if (!isWord(token, 'execute')) continue;
      if (index > 0 && !executePrefixes.has(tokens[index - 1].value)) continue;
      const query = tokens[index + 1];
      const afterQuery = tokens[index + 2];
      if (isLiteral(query) && (!afterQuery || executeClauses.has(afterQuery.value))) continue;
      lines.add(body.line + token.line - 1);
    }
  }
}

// The lint follows same-file calls by name. It does not trace catalog values passed
// between blocks, catalog reads or calls written inside an EXECUTEd string, calls made
// through a parameter default, operator or aggregate, or calls fired by triggers.
// The pending-migration deploy screen still holds DO blocks with dynamic SQL for approval.
function catalogExecuteLines(source) {
  const lines = new Set();
  const routines = new Map();
  const migrationStatements = [];
  const statements = splitTopLevelSqlStatements(lexSqlForIsolation(source));

  function referencedRoutines(tokens) {
    return calledFunctions(tokens, { completeNamesOnly: true }).flatMap(({ name }) => {
      const baseName = name.split('.').pop();
      return (routines.get(baseName) ?? []).filter(routine =>
        name === routine.name || name === baseName || routine.name === baseName);
    });
  }

  for (let index = 0; index < statements.length; index += 1) {
    const { tokens } = statements[index];
    if (isWord(tokens[0], 'do')) {
      const languageAt = languageIndex(tokens);
      if (languageAt >= 0 && !isPlpgsql(tokens[languageAt + 1])) continue;
      const body = tokens[languageAt === 1 ? 3 : 1];
      if (!isLiteral(body)) continue;
      const lexedBody = lexSqlForIsolation(body.body ?? body.literal);
      addCatalogExecuteLines(body, lexedBody, lines);
      migrationStatements.push(lexedBody.tokens);
      continue;
    }

    const kind = tokens[isWord(tokens[1], 'or') ? 3 : 1];
    if (isWord(tokens[0], 'create') && (isWord(kind, 'function') || isWord(kind, 'procedure'))) {
      const [declaration] = calledFunctions(tokens, { completeNamesOnly: true });
      if (!declaration) continue;
      const body = tokens.find((token, offset) => isLiteral(token) && isWord(tokens[offset - 1], 'as'));
      const executeLines = new Set();
      const bodyStatements = [];
      if (body) {
        const languageAt = languageIndex(tokens);
        const token = languageAt >= 0 ? tokens[languageAt + 1] : undefined;
        const language = token?.literal ?? token?.value;
        if (language === 'plpgsql' || language === 'sql') {
          const lexedBody = lexSqlForIsolation(body.body ?? body.literal);
          bodyStatements.push(lexedBody.tokens);
          if (language === 'plpgsql') addCatalogExecuteLines(body, lexedBody, executeLines);
        }
      } else {
        const bodyStart = tokens.findIndex((token, offset) => isWord(token, 'return') ||
          (isWord(token, 'begin') && isWord(tokens[offset + 1], 'atomic')));
        if (bodyStart >= 0) bodyStatements.push(tokens.slice(bodyStart));
        // Semicolons inside an inline SQL body do not end its CREATE statement.
        if (isWord(tokens[bodyStart], 'begin')) {
          while (index + 1 < statements.length) {
            const { tokens: part } = statements[++index];
            if (part.length === 1 && isWord(part[0], 'end')) break;
            bodyStatements.push(part);
          }
        }
      }
      const { name } = declaration;
      const baseName = name.split('.').pop();
      const definitions = routines.get(baseName) ?? [];
      definitions.push({ name, bodyStatements, executeLines });
      routines.set(baseName, definitions);
      continue;
    }

    // Routine signatures in grants and other metadata statements do not run the routine.
    if (['grant', 'revoke', 'comment', 'security'].some(word => isWord(tokens[0], word))) continue;
    if (['alter', 'drop'].some(word => isWord(tokens[0], word)) &&
        ['function', 'procedure', 'routine'].some(word => isWord(tokens[1], word))) continue;
    migrationStatements.push(tokens);
  }

  const definitions = [...routines.values()].flat();
  for (const routine of definitions) routine.calls = routine.bodyStatements.flatMap(referencedRoutines);

  // Propagate the original EXECUTE locations even through mutually recursive routines.
  let changed;
  do {
    changed = false;
    for (const { calls, executeLines } of definitions) {
      const previousSize = executeLines.size;
      for (const called of calls) {
        for (const line of called.executeLines) executeLines.add(line);
      }
      if (executeLines.size > previousSize) changed = true;
    }
  } while (changed);

  if (definitions.some(routine => routine.executeLines.size)) {
    for (const tokens of migrationStatements) {
      for (const { executeLines } of referencedRoutines(tokens)) {
        for (const line of executeLines) lines.add(line);
      }
    }
  }
  return [...lines].sort((left, right) => left - right);
}

function eventBaseSha(event) {
  const base = event.pull_request?.base?.sha || event.merge_group?.base_sha || event.inputs?.base_sha || '';
  if (base && !/^[0-9a-f]{40}$/i.test(base)) throw new Error('Invalid exact base SHA in GitHub event.');
  return base;
}

function main(argv = process.argv.slice(2)) {
  const index = argv.indexOf('--base');
  const full = index < 0 && process.env.MANAGED_GRANTS_LINT_MODE === 'full';
  const root = path.resolve(__dirname, '../../..');
  let files;
  if (full) {
    files = listAllActiveMigrations({ rootDir: path.join(root, 'supabase', 'migrations') });
  } else {
    const event = index < 0 && process.env.GITHUB_EVENT_PATH
      ? JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')) : {};
    const eventBase = eventBaseSha(event);
    const baseRef = index >= 0 ? argv[index + 1] : resolveBaseRef(eventBase ? { baseArg: eventBase } : {});
    if (!baseRef) throw new Error('A proven PR/base ref is required; pass --base for a local check.');
    files = listChangedActiveMigrations({ baseRef });
  }
  const failures = [];
  for (const file of files) {
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    const result = scanFile(file, source);
    if (!result.allowed) for (const finding of result.findings) failures.push(`${file}:${finding.line}: ${finding.kind}: ${finding.statement}`);
    if (!full) for (const line of catalogExecuteLines(source)) {
      failures.push(`${file}:${line}: static-function-migration: use static CREATE OR REPLACE FUNCTION and explicit grants. Catalog-derived EXECUTE is forbidden (docs/product/standards/backend/migrations.md#masarx-migration-rules).`);
    }
  }
  if (failures.length) throw new Error(failures.join('\n'));
  const scope = full ? 'active' : 'changed';
  console.log(`[supabase-managed-grants] OK: ${files.length} ${scope} migrations; historical baseline and hash-bound reviewed exceptions only.`);
}
if (require.main === module) {
  try { main(); } catch (error) { console.error(`[supabase-managed-grants] ${error.message}`); process.exitCode = 1; }
}
module.exports = { withoutComments, findManagedMutations, scanFile, eventBaseSha, main };
