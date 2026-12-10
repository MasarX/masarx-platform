const { lexSqlForIsolation, splitTopLevelSqlStatements } = require('../../scripts/ci-hosted/sql-lexer.cjs');

/** Return statement text without its terminating semicolon. */
function splitStatements(sql) {
  return splitTopLevelSqlStatements(lexSqlForIsolation(sql)).map(({ start, end, terminated }) =>
    sql.slice(start, terminated ? end - 1 : end),
  );
}

module.exports = { splitStatements };
