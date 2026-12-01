const {
  calledFunctions, findMatchingCloseParen, lexSqlForIsolation, splitTopLevelSqlStatements,
} = require('../pr-validation-focused-isolation');

const isWord = (token, word) => token?.type === 'identifier' && token.value === word;
const isLiteral = token => token?.type === 'string' || token?.type === 'dollar_body';
const baseName = name => name.split('.').pop();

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

function decodeBody(token) {
  return lexSqlForIsolation(token.body ?? token.literal);
}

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
  const doBlocks = [];
  const migrationStatements = [];

  function collect(lexed, { lineOffset = 0, inBlock = false, definitionsOnly = false } = {}) {
    const statements = splitTopLevelSqlStatements(lexed);

    for (let index = 0; index < statements.length; index += 1) {
      let { tokens } = statements[index];
      if (inBlock) {
        const start = tokens.findIndex((token, offset) =>
          startsBlockStatement(tokens, offset) &&
          (isWord(token, 'create') || (
            isWord(token, 'execute') && tokens.length === offset + 2 && isLiteral(tokens[offset + 1])
          )));
        if (start > 0) {
          // Conditions before the statement may themselves call a helper.
          migrationStatements.push(tokens.slice(0, start));
          tokens = tokens.slice(start);
        }
        if (start >= 0 && isWord(tokens[0], 'execute')) {
          collect(decodeBody(tokens[1]), { lineOffset: lineOffset + tokens[1].line - 1, definitionsOnly: true });
          continue;
        }
      }
      if (!inBlock && !definitionsOnly && isWord(tokens[0], 'do')) {
        const languageAt = clauseIndex(tokens, token => isWord(token, 'language'));
        const language = tokens[languageAt + 1];
        if (languageAt >= 0 && (language?.literal ?? language?.value) !== 'plpgsql') continue;
        const body = tokens[languageAt === 1 ? 3 : 1];
        if (!isLiteral(body)) continue;
        const block = { line: lineOffset + body.line, lexed: decodeBody(body) };
        doBlocks.push(block);
        collect(block.lexed, { lineOffset: block.line - 1, inBlock: true });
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
        const { name } = declaration;
        const key = baseName(name);
        const overloads = definitions.get(key) ?? [];
        overloads.push({ name, language, body, bodyLine: body && lineOffset + body.line, inlineStatements });
        definitions.set(key, overloads);
        continue;
      }

      if (!definitionsOnly) migrationStatements.push(tokens);
    }
  }

  collect(lexed);

  function references(tokens) {
    // Routine signatures are inert, but a preceding block condition can call a routine.
    const metadataAt = tokens.findIndex((_, offset) =>
      startsBlockStatement(tokens, offset) && isRoutineMetadata(tokens, offset));
    const executable = metadataAt < 0 ? tokens : tokens.slice(0, metadataAt);
    return calledFunctions(executable, { completeNamesOnly: true }).flatMap(({ name, index }) => {
      const key = baseName(name);
      return (definitions.get(key) ?? [])
        .filter(routine => name === routine.name || name === key || routine.name === key)
        .map(routine => ({ routine, tokens: executable, index }));
    });
  }

  const calls = definitions.size ? migrationStatements.flatMap(references) : [];
  const routines = new Set(calls.map(call => call.routine));
  // Set iteration visits newly reached routines once, even with recursion.
  for (const routine of routines) {
    if (routine.body && ['plpgsql', 'sql'].includes(routine.language)) {
      routine.lexed = decodeBody(routine.body);
      routine.statements = splitTopLevelSqlStatements(routine.lexed).map(({ tokens }) => tokens);
    } else if (!routine.body && (routine.language === 'sql' || !routine.language)) {
      routine.statements = routine.inlineStatements;
    }
    for (const tokens of routine.statements ?? []) {
      for (const call of references(tokens)) {
        routines.add(call.routine);
        calls.push(call);
      }
    }
  }
  return { doBlocks, calls, routines };
}

module.exports = { callArguments, isLiteral, isWord, trackMigrationRoutines };
