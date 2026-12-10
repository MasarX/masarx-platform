// #2261: every user_type lookup row the migrations seed has its name in both shared catalogs
// (ui.resourceDetail.values.user_type), with the English equal to the row label. A role added by a later migration
// without catalog entries fails here, instead of showing English text or the fallback on Arabic screens.
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '../../..');
const migrationsDir = path.join(repoRoot, 'supabase/migrations');
const ARABIC_SCRIPT = /[؀-ۿ]/;

/** SQL statements split at top-level semicolons; quoted text and line comments never split. */
function splitStatements(sql) {
  const statements = [];
  let start = 0;
  let i = 0;
  while (i < sql.length) {
    if (sql[i] === "'") {
      i += 1;
      while (i < sql.length && !(sql[i] === "'" && sql[i + 1] !== "'")) i += sql[i] === "'" ? 2 : 1;
      i += 1;
    } else if (sql[i] === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') i += 1;
    } else if (sql[i] === ';') {
      statements.push(sql.slice(start, i));
      start = i + 1;
      i += 1;
    } else {
      i += 1;
    }
  }
  statements.push(sql.slice(start));
  return statements;
}

// Row shapes the migrations use: a (category, value, label) tuple in a multi-category insert; a (value, label) tuple
// in a VALUES list; `SELECT def.id, 'value', 'label'`; and `VALUES (v_user_type_definition_id, 'value', 'label'`.
const CATEGORY_TUPLE = /\(\s*'user_type'\s*,\s*'([a-z][a-z0-9_]*)'\s*,\s*'([^']+)'/g;
const ROW_TUPLE = /(?<![\w)])\(\s*'([a-z][a-z0-9_]*)'\s*,\s*'([^']+)'/g;
const SELECT_ROW = /SELECT\s+[\w.]+\s*,\s*'([a-z][a-z0-9_]*)'\s*,\s*'([^']+)'/g;
const VARIABLE_ROW = /\(\s*v_user_type_\w*\s*,\s*'([a-z][a-z0-9_]*)'\s*,\s*'([^']+)'/g;
// A user_type-only insert names its definition through a CTE on the category or a v_user_type_* variable.
const USER_TYPE_DEFINITION = /category\s*=\s*'user_type'|v_user_type_\w*definition/i;

function readSeededUserTypes() {
  const seeds = new Map();
  const unparsed = [];
  const files = fs.readdirSync(migrationsDir).filter((name) => name.endsWith('.sql')).sort();
  for (const file of files) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    for (const statement of splitStatements(sql)) {
      if (!/INSERT\s+INTO\s+public\.lookup_values\b/i.test(statement)) continue;
      let rows = [...statement.matchAll(CATEGORY_TUPLE)];
      if (rows.length === 0) {
        if (!USER_TYPE_DEFINITION.test(statement)) continue;
        rows = [
          ...statement.matchAll(ROW_TUPLE),
          ...statement.matchAll(SELECT_ROW),
          ...statement.matchAll(VARIABLE_ROW),
        ];
        if (rows.length === 0) unparsed.push(file);
      }
      // Files are read in migration order, so a later seed of the same key wins.
      for (const [, key, label] of rows) seeds.set(key, { label, file });
    }
  }
  return { seeds, unparsed };
}

function readUserTypeCatalog(locale) {
  const messages = JSON.parse(fs.readFileSync(path.join(repoRoot, `packages/config/messages/${locale}.json`), 'utf8'));
  return messages.ui?.resourceDetail?.values?.user_type ?? {};
}

describe('user_type role names in the shared catalogs (#2261)', () => {
  const { seeds, unparsed } = readSeededUserTypes();
  const en = readUserTypeCatalog('en');
  const ar = readUserTypeCatalog('ar');

  it('reads every user_type lookup insert in the migrations', () => {
    expect(unparsed).toEqual([]);
    // The roles seeded on main when this guard was added; the list only grows.
    expect([...seeds.keys()]).toEqual(
      expect.arrayContaining([
        'super_admin',
        'ops_admin',
        'account_manager',
        'client_admin',
        'sender_user',
        'driver',
        'dispatcher',
        'finance_viewer',
        'fleet_manager',
        'billing_viewer',
        'tenant_integrations_approver',
        'fieldops_money_driver',
      ]),
    );
  });

  it('names every seeded role in English exactly as its lookup row does', () => {
    const mismatches = [...seeds]
      .filter(([key, { label }]) => en[key] !== label)
      .map(([key, { label, file }]) => `${key}: row "${label}" (${file}), catalog "${en[key] ?? ''}"`);
    expect(mismatches).toEqual([]);
  });

  it('names every seeded role in Arabic', () => {
    const missing = [...seeds.keys()].filter((key) => typeof ar[key] !== 'string' || !ARABIC_SCRIPT.test(ar[key]));
    expect(missing).toEqual([]);
  });

  it('holds no role name without a seeded user_type row', () => {
    const stale = [...new Set([...Object.keys(en), ...Object.keys(ar)])].filter((key) => !seeds.has(key));
    expect(stale).toEqual([]);
  });
});
