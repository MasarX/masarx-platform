'use strict';

function lexSqlForIsolation(sourceValue) {
  const source = String(sourceValue == null ? '' : sourceValue);
  const masked = source.split('');
  const tokens = [];
  const regions = [];
  const metaCommands = [];
  const errors = [];
  let index = 0;
  let line = 1;
  let column = 1;

  const mark = () => ({ index, line, column });
  const consumeTo = (end, shouldMask = false) => {
    while (index < end) {
      const char = source[index];
      if (shouldMask && char !== '\r' && char !== '\n') masked[index] = ' ';
      if (char === '\n') {
        line += 1;
        column = 1;
      } else {
        column += 1;
      }
      index += 1;
    }
  };
  const addToken = (type, start, end, value, extra = {}) => {
    tokens.push({ type, value, start: start.index, end, line: start.line, column: start.column, ...extra });
  };
  const lexicalError = (code, start) => errors.push({ code, index: start.index, line: start.line, column: start.column });

  while (index < source.length) {
    const start = mark();
    const char = source[index];
    const next = source[index + 1] || '';

    if (/\s/u.test(char)) {
      consumeTo(index + 1, false);
      continue;
    }

    if (char === '-' && next === '-') {
      let end = index + 2;
      while (end < source.length && source[end] !== '\r' && source[end] !== '\n') end += 1;
      regions.push({ type: 'line_comment', start: start.index, end, line: start.line, column: start.column });
      consumeTo(end, true);
      continue;
    }

    if (char === '/' && next === '*') {
      let cursor = index + 2;
      let depth = 1;
      while (cursor < source.length && depth > 0) {
        if (source[cursor] === '/' && source[cursor + 1] === '*') {
          depth += 1;
          cursor += 2;
        } else if (source[cursor] === '*' && source[cursor + 1] === '/') {
          depth -= 1;
          cursor += 2;
        } else {
          cursor += 1;
        }
      }
      if (depth > 0) lexicalError('sql_lex_unterminated_block_comment', start);
      const end = depth > 0 ? source.length : cursor;
      regions.push({ type: 'block_comment', start: start.index, end, line: start.line, column: start.column });
      consumeTo(end, true);
      continue;
    }

    const isEscapedString = (char === 'e' || char === 'E') && next === "'";
    if (char === "'" || isEscapedString) {
      const quoteIndex = isEscapedString ? index + 1 : index;
      let cursor = quoteIndex + 1;
      let closed = false;
      let literal = '';
      while (cursor < source.length) {
        if (source[cursor] === "'" && source[cursor + 1] === "'") {
          literal += "'";
          cursor += 2;
          continue;
        }
        if (isEscapedString && source[cursor] === '\\' && cursor + 1 < source.length) {
          literal += source[cursor + 1];
          cursor += 2;
          continue;
        }
        if (source[cursor] === "'") {
          cursor += 1;
          closed = true;
          break;
        }
        literal += source[cursor];
        cursor += 1;
      }
      if (!closed) lexicalError('sql_lex_unterminated_single_quote', start);
      const end = closed ? cursor : source.length;
      regions.push({ type: 'string', start: start.index, end, line: start.line, column: start.column });
      addToken('string', start, end, '?', { literal, escaped: isEscapedString });
      consumeTo(end, true);
      continue;
    }

    if (char === '"') {
      let cursor = index + 1;
      let closed = false;
      let identifier = '';
      while (cursor < source.length) {
        if (source[cursor] === '"' && source[cursor + 1] === '"') {
          identifier += '"';
          cursor += 2;
          continue;
        }
        if (source[cursor] === '"') {
          cursor += 1;
          closed = true;
          break;
        }
        identifier += source[cursor];
        cursor += 1;
      }
      if (!closed) lexicalError('sql_lex_unterminated_double_quote', start);
      const end = closed ? cursor : source.length;
      regions.push({ type: 'quoted_identifier', start: start.index, end, line: start.line, column: start.column });
      addToken('quoted_identifier', start, end, identifier.toLowerCase(), { identifier });
      consumeTo(end, true);
      continue;
    }

    if (char === '$' && !/[A-Za-z0-9_$]/u.test(source[index - 1] || '')) {
      const match = source.slice(index).match(/^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/u);
      if (match) {
        const delimiter = match[0];
        const bodyStart = index + delimiter.length;
        const closeIndex = source.indexOf(delimiter, bodyStart);
        if (closeIndex < 0) {
          lexicalError('sql_lex_unterminated_dollar_quote', start);
          const body = source.slice(bodyStart);
          regions.push({ type: 'dollar_body', start: start.index, end: source.length, line: start.line, column: start.column });
          addToken('dollar_body', start, source.length, '?', { delimiter, body });
          consumeTo(source.length, true);
          continue;
        }
        const end = closeIndex + delimiter.length;
        const body = source.slice(bodyStart, closeIndex);
        regions.push({ type: 'dollar_body', start: start.index, end, line: start.line, column: start.column });
        addToken('dollar_body', start, end, '?', { delimiter, body });
        consumeTo(end, true);
        continue;
      }
    }

    if (char === '\\') {
      metaCommands.push({ code: 'psql_meta_command', index: start.index, line: start.line, column: start.column });
      addToken('symbol', start, index + 1, char);
      consumeTo(index + 1, false);
      continue;
    }

    if (/[A-Za-z_]/u.test(char)) {
      let end = index + 1;
      while (end < source.length && /[A-Za-z0-9_$]/u.test(source[end])) end += 1;
      addToken('identifier', start, end, source.slice(index, end).toLowerCase());
      consumeTo(end, false);
      continue;
    }

    if (/[0-9]/u.test(char)) {
      let end = index + 1;
      while (end < source.length && /[0-9.]/u.test(source[end])) end += 1;
      addToken('number', start, end, source.slice(index, end));
      consumeTo(end, false);
      continue;
    }

    addToken(char === ';' ? 'semicolon' : 'symbol', start, index + 1, char);
    consumeTo(index + 1, false);
  }

  return {
    sourceLength: source.length,
    maskedSql: masked.join(''),
    tokens,
    regions,
    metaCommands,
    errors,
  };
}

function splitTopLevelSqlStatements(lexed) {
  const statements = [];
  let current = [];
  for (const token of lexed.tokens || []) {
    if (token.type === 'semicolon') {
      if (current.length) {
        statements.push({
          tokens: current,
          start: current[0].start,
          end: token.end,
          line: current[0].line,
          column: current[0].column,
          terminated: true,
        });
      }
      current = [];
    } else {
      current.push(token);
    }
  }
  if (current.length) {
    statements.push({
      tokens: current,
      start: current[0].start,
      end: current[current.length - 1].end,
      line: current[0].line,
      column: current[0].column,
      terminated: false,
    });
  }
  return statements;
}

function findMatchingCloseParen(tokens, openIndex) {
  let depth = 0;
  for (let index = openIndex; index < tokens.length; index += 1) {
    if (tokens[index].type !== 'symbol') continue;
    if (tokens[index].value === '(') depth += 1;
    if (tokens[index].value === ')') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

module.exports = { findMatchingCloseParen, lexSqlForIsolation, splitTopLevelSqlStatements };
