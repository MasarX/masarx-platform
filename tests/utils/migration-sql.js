const { lexSqlForIsolation, splitTopLevelSqlStatements } = require('../../scripts/ci-hosted/sql-lexer.cjs');

/** Split migrations and anonymous SQL blocks without splitting quoted values. */
function splitStatements(sql) {
  return splitTopLevelSqlStatements(lexSqlForIsolation(sql)).flatMap(({ tokens, start, end, terminated }) => {
    const block = tokens[0].value === 'do' && tokens.find((token) => token.type === 'dollar_body');
    return block ? splitStatements(block.body) : [sql.slice(start, terminated ? end - 1 : end)];
  });
}

module.exports = { splitStatements };
