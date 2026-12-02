const {
  calledFunctions, findMatchingCloseParen, lexSqlForIsolation, splitTopLevelSqlStatements,
} = require('../pr-validation-focused-isolation');

const isWord = (token, word) => token?.type === 'identifier' && token.value === word;
const isLiteral = token => token?.type === 'string' || token?.type === 'dollar_body';
const MAX_SQL_NESTING_DEPTH = 16;
const SQL_NESTING_LIMIT_REASON = `SQL routine collection exceeded the nesting limit (${MAX_SQL_NESTING_DEPTH})`;

function startsBlockStatement(tokens, index) {
  return index === 0 || ['begin', 'then', 'else', 'loop'].some(word => isWord(tokens[index - 1], word));
}

function isRoutineMetadata(tokens, index) {
  const token = tokens[index];
  const next = tokens[index + 1];
  return ['grant', 'revoke'].some(word => isWord(token, word)) ||
    (isWord(token, 'comment') && isWord(next, 'on')) ||
    (isWord(token, 'security') && isWord(next, 'label')) ||
    (['alter', 'drop'].some(word => isWord(token, word)) &&
      ['function', 'procedure', 'routine'].some(word => isWord(next, word)));
}

// A parameter or result column can have the same name as a declaration clause.
function clauseIndex(tokens, matches) {
  let depth = 0;
  return tokens.findIndex((token, index) => {
    if (token.type === 'symbol' && token.value === '(') depth += 1;
    if (token.type === 'symbol' && token.value === ')') depth -= 1;
    return depth === 0 && matches(token, index);
  });
}

function staticExecuteSql(expression) {
  const format = isWord(expression[0], 'format') && expression[1]?.value === '(';
  const literal = format ? expression[2] : expression.length === 1 && expression[0];
  if (!isLiteral(literal)) return null;
  const sql = literal.body ?? literal.literal;
  if (!format) return { sql, line: literal.line };
  if (!/^(?:[^%]|%[%ILil])*$/.test(sql)) return null;
  const template = sql.toLowerCase();
  let placeholder = 'placeholder';
  while (template.includes(placeholder)) placeholder += '_';
  return {
    sql: sql.replace(/%([%ILil])/g, (_, code) => code === '%' ? '%' : placeholder),
    line: literal.line,
    placeholder,
  };
}

function routineName(name) {
  const dot = name.lastIndexOf('.');
  return { key: name.slice(dot + 1), schema: dot < 0 ? '' : name.slice(0, dot) };
}

const isRenderedIdentifier = (name, placeholders) => placeholders.some(placeholder => name.includes(placeholder));

function callArguments({ tokens, index }) {
  const open = tokens.findIndex(token => token.start > index && token.type === 'symbol' && token.value === '(');
  if (open < 0) return [];
  const close = findMatchingCloseParen(tokens, open);
  return close < 0 ? [] : tokens.slice(open + 1, close);
}

// Follow calls written in SQL. Calls inside EXECUTE strings or through defaults,
// operators, aggregates or triggers are outside the routine tracker. A CASE
// expression that uses revoke as a result can resemble routine metadata.
function trackMigrationRoutines(lexed) {
  const definitions = new Map();
  const dynamicDefinitions = [];
  const doBlocks = [];
  const migrationStatements = [];
  let limitLine;

  function collect(statements, { lineOffset = 0, block, callSites, depth = 0, placeholders = [] }) {
    if (depth > MAX_SQL_NESTING_DEPTH) {
      limitLine = lineOffset + 1;
      return;
    }
    for (let index = 0; index < statements.length && !limitLine; index += 1) {
      let { tokens } = statements[index];
      if (block) {
        const start = tokens.findIndex((token, offset) =>
          (['create', 'do', 'execute'].some(word => isWord(token, word)) &&
            startsBlockStatement(tokens, offset)) ||
          (block === 'routine' && isWord(token, 'execute') &&
            ['query', 'in', 'for'].some(word => isWord(tokens[offset - 1], word))));
        if (start > 0) {
          // Conditions before the statement may themselves call a helper.
          callSites?.push(tokens.slice(0, start));
          tokens = tokens.slice(start);
        }
      }
      if (isWord(tokens[0], 'execute')) {
        const query = staticExecuteSql(tokens.slice(1));
        if (query) {
          // The format arguments are evaluated outside the rendered SQL.
          if (query.placeholder) callSites?.push(tokens.slice(3));
          collect(splitTopLevelSqlStatements(lexSqlForIsolation(query.sql)), {
            lineOffset: lineOffset + query.line - 1, depth: depth + 1,
            placeholders: query.placeholder ? [...placeholders, query.placeholder] : placeholders,
          });
          continue;
        }
      }
      if (isWord(tokens[0], 'do')) {
        const languageAt = clauseIndex(tokens, token => isWord(token, 'language'));
        const language = tokens[languageAt + 1];
        if (languageAt >= 0 && (language?.literal ?? language?.value) !== 'plpgsql') continue;
        const body = tokens[languageAt === 1 ? 3 : 1];
        if (!isLiteral(body)) continue;
        const bodyLexed = lexSqlForIsolation(body.body ?? body.literal);
        const line = lineOffset + body.line;
        if (depth === 0) doBlocks.push({ line, lexed: bodyLexed });
        collect(splitTopLevelSqlStatements(bodyLexed), {
          lineOffset: line - 1, block: 'do', depth: depth + 1, placeholders,
          // Only top-level DO bodies contribute migration-time calls.
          callSites: depth === 0 ? callSites : undefined,
        });
        continue;
      }

      const kind = tokens[isWord(tokens[1], 'or') ? 3 : 1];
      if (isWord(tokens[0], 'create') && (isWord(kind, 'function') || isWord(kind, 'procedure'))) {
        const [declaration] = calledFunctions(tokens, { completeNamesOnly: true });
        if (!declaration) continue;
        const languageAt = clauseIndex(tokens, token => isWord(token, 'language'));
        const languageToken = languageAt >= 0 ? tokens[languageAt + 1] : undefined;
        const language = languageToken?.literal ?? languageToken?.value;
        const bodyAt = clauseIndex(tokens, (token, offset) => isWord(token, 'as') && isLiteral(tokens[offset + 1]));
        const body = bodyAt >= 0 ? tokens[bodyAt + 1] : undefined;
        let inlineStatements = null;
        if (!body) {
          const start = clauseIndex(tokens, (token, offset) => isWord(token, 'return') ||
            (isWord(token, 'begin') && isWord(tokens[offset + 1], 'atomic')));
          if (isWord(tokens[start], 'return')) inlineStatements = [tokens.slice(start)];
          if (isWord(tokens[start], 'begin')) {
            inlineStatements = [tokens.slice(start + 2)];
            // The shared lexer splits the semicolons inside BEGIN ATOMIC too.
            while (index + 1 < statements.length) {
              const { tokens: part } = statements[++index];
              if (part.length === 1 && isWord(part[0], 'end')) break;
              inlineStatements.push(part);
            }
          }
        }
        const { key, schema } = routineName(declaration.name);
        const routine = {
          schema, language, placeholders, callSites: [],
          dynamicSchema: isRenderedIdentifier(schema, placeholders),
        };
        if (isRenderedIdentifier(key, placeholders)) {
          dynamicDefinitions.push(routine);
        } else {
          const overloads = definitions.get(key) ?? [];
          overloads.push(routine);
          definitions.set(key, overloads);
        }
        let bodyStatements;
        if (body && ['plpgsql', 'sql'].includes(language)) {
          routine.bodyLine = lineOffset + body.line;
          routine.lexed = lexSqlForIsolation(body.body ?? body.literal);
          bodyStatements = splitTopLevelSqlStatements(routine.lexed);
        } else if (!body && (language === 'sql' || !language)) {
          bodyStatements = inlineStatements?.map(tokens => ({ tokens }));
        }
        if (bodyStatements) {
          routine.statements = bodyStatements.map(({ tokens }) => tokens);
          collect(bodyStatements, {
            lineOffset: body ? routine.bodyLine - 1 : lineOffset,
            block: language === 'plpgsql' ? 'routine' : undefined,
            depth: depth + 1, placeholders, callSites: routine.callSites,
          });
        }
        continue;
      }

      callSites?.push(tokens);
    }
  }

  collect(splitTopLevelSqlStatements(lexed), { callSites: migrationStatements });
  if (limitLine) return { limitLine };

  function references(tokens, placeholders = []) {
    // Routine signatures are inert, but a preceding block condition can call a routine.
    const metadataAt = tokens.findIndex((_, offset) =>
      startsBlockStatement(tokens, offset) && isRoutineMetadata(tokens, offset));
    const executable = metadataAt < 0 ? tokens : tokens.slice(0, metadataAt);
    return calledFunctions(executable, { completeNamesOnly: true }).flatMap(({ name, index }) => {
      const { key, schema } = routineName(name);
      // A rendered identifier can stand for any name in that position.
      const overloads = isRenderedIdentifier(key, placeholders)
        ? [...definitions.values()].flat()
        : definitions.get(key) ?? [];
      const dynamicSchema = isRenderedIdentifier(schema, placeholders);
      return [...overloads, ...dynamicDefinitions]
        .filter(routine => !schema || !routine.schema || schema === routine.schema ||
          dynamicSchema || routine.dynamicSchema)
        .map(routine => ({ routine, tokens: executable, index }));
    });
  }

  const calls = migrationStatements.flatMap(tokens => references(tokens));
  const routines = new Set(calls.map(call => call.routine));
  // Set iteration visits newly reached routines once, even with recursion.
  for (const routine of routines) {
    for (const call of routine.callSites.flatMap(tokens => references(tokens, routine.placeholders))) {
      routines.add(call.routine);
      calls.push(call);
    }
  }
  return { doBlocks, calls, routines };
}

module.exports = {
  callArguments, isLiteral, isWord, MAX_SQL_NESTING_DEPTH, SQL_NESTING_LIMIT_REASON, staticExecuteSql,
  trackMigrationRoutines,
};
