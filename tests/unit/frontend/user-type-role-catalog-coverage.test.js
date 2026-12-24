// #2261: every user_type lookup row the migrations seed has its name in both shared catalogs
// (ui.resourceDetail.values.user_type), with the English equal to the row label. A role added by a later migration
// without catalog entries fails here, instead of showing English text or the fallback on Arabic screens.
const fs = require('node:fs');
const path = require('node:path');
const { splitStatements } = require('../../utils/migration-sql');
const { lexSqlForIsolation } = require('../../../scripts/ci-hosted/sql-lexer.cjs');

const repoRoot = path.resolve(__dirname, '../../..');
const migrationsDir = path.join(repoRoot, 'supabase/migrations');
const ARABIC_SCRIPT = /[؀-ۿ]/;

// Only replay writes whose role keys, labels and active state can be read as literals.
const USER_TYPE = /\buser_type\b|\bv_user_type_\w*/i;
const LOOKUP_VALUES = /\blookup_values\b/i;
const TARGET = String.raw`\s+(?:ONLY\s*\(?\s*)?(?:(?:public|"public")\s*\.\s*)?(?:lookup_values|"lookup_values")(?![\w$"])`;
const MUTATION = String.raw`UPDATE|DELETE\s+FROM`;
const WRITE = new RegExp(String.raw`\b(INSERT\s+INTO|${MUTATION})${TARGET}`, 'gi');
const MUTATION_WITHOUT_CATEGORY = new RegExp(String.raw`\b(?:${MUTATION})${TARGET}`, 'i');
const DEFINITION_QUERY = String.raw`SELECT\s+id\s+FROM\s+(?:public\.)?lookup_definitions\s+WHERE\s+category\s*=\s*'user_type'(?:\s+LIMIT\s+1)?`;
const DEFINITION_ID = new RegExp(String.raw`^(?:v_user_type_\w+|\(\s*${DEFINITION_QUERY}\s*\))$`, 'i');
const IDENTITY_COLUMNS = ['lookup_definition_id', 'value'];
const CATALOG_COLUMNS = [...IDENTITY_COLUMNS, 'label', 'status', 'is_active'];
const KEY = /^[a-z][a-z0-9_]*$/;

function withoutComments(sql, regions) {
  let result = '';
  let start = 0;
  for (const region of regions) {
    if (!region.type.endsWith('_comment')) continue;
    result += sql.slice(start, region.start) + ' '.repeat(region.end - region.start);
    start = region.end;
  }
  return result + sql.slice(start);
}

function splitSqlList(sql, separator = ',') {
  const { tokens } = lexSqlForIsolation(sql);
  const parts = [];
  let start = 0;
  let depth = 0;
  for (const [index, token] of tokens.entries()) {
    if (token.type !== 'symbol' && token.type !== 'identifier') continue;
    const onConflict = token.value === 'on' && tokens[index + 1]?.value === 'conflict';
    if (depth === 0 && (separator === token.value || (separator === 'on conflict' && onConflict))) {
      parts.push(sql.slice(start, token.start).trim());
      start = token.end;
    }
    if (token.value === '(' || token.value === '[') depth++;
    if (token.value === ')' || token.value === ']') depth--;
  }
  return [...parts, sql.slice(start).trim()];
}

function stringLiteral(sql) {
  return /^'(?:[^']|'')*'$/.test(sql) ? sql.slice(1, -1).replace(/''/g, "'") : undefined;
}

function valuesRows(sql) {
  return splitSqlList(sql).map((row) => {
    const tuple = row.match(/^\(([\s\S]*)\)$/);
    return tuple ? splitSqlList(tuple[1]) : [];
  });
}

function insertRows(sql, definition) {
  const values = sql.match(/^VALUES\s*([\s\S]+)$/i);
  if (values) return valuesRows(values[1]);

  const [select, from, extra] = splitSqlList(sql, 'from');
  if (!/^SELECT\s/i.test(select) || !from || extra) return [];
  const projection = splitSqlList(select.replace(/^SELECT\s+/i, ''));
  if (definition && from.toLowerCase() === definition) {
    return [projection.map((column) => column.toLowerCase() === `${definition}.id` ? "'user_type'" : column)];
  }
  const direct = from.match(/^(?:public\.)?lookup_definitions\s+(?:AS\s+)?(\w+)\s+WHERE\s+(?:(\w+)\.)?category\s*=\s*'user_type'$/i);
  if (direct && (!direct[2] || direct[1].toLowerCase() === direct[2].toLowerCase())) {
    return [projection.map((column) => column.toLowerCase() === `${direct[1].toLowerCase()}.id` ? "'user_type'" : column)];
  }

  // The shared seed joins a multi-category VALUES table. The user_type CTE cross joins its own VALUES table.
  const join = from.match(/^(\w+)\s+CROSS\s+JOIN\s*\(\s*VALUES\s+([\s\S]+)\)\s+AS\s+(\w+)\s*\(([^()]+)\)$/i);
  const mixed = from.match(/^(?:public\.)?lookup_definitions\s+(\w+)\s+JOIN\s*\(\s*VALUES\s+([\s\S]+)\)\s+AS\s+(\w+)\s*\(([^()]+)\)\s+ON\s+(\w+)\.category\s*=\s*(\w+)\.category$/i);
  if (join && join[1].toLowerCase() !== definition) return [];
  if (mixed && (mixed[1].toLowerCase() !== mixed[5].toLowerCase() ||
    mixed[3].toLowerCase() !== mixed[6].toLowerCase())) return [];
  if (!join && !mixed) return [];

  const [, definitionAlias, rows, alias, fields] = join ?? mixed;
  const fieldNames = splitSqlList(fields.toLowerCase());
  const sourceColumns = fieldNames.map((column) => `${alias.toLowerCase()}.${column}`);
  const categoryIndex = fieldNames.indexOf('category');
  if (mixed && categoryIndex < 0) return [];
  return valuesRows(rows).map((row) => {
    if (row.length !== fieldNames.length) return [];
    return projection.map((column) => {
      const field = column.toLowerCase();
      if (field === `${definitionAlias.toLowerCase()}.id`) return mixed ? row[categoryIndex] : "'user_type'";
      return row[sourceColumns.indexOf(field)] ?? column;
    });
  });
}

function catalogFields(fields) {
  const result = {};
  for (const [column, expression] of Object.entries(fields)) {
    if (column === 'label' || column === 'status') {
      const literal = stringLiteral(expression);
      if (literal === undefined) return null;
      result[column] = literal;
    }
    if (column === 'is_active') {
      if (!/^(true|false)$/i.test(expression)) return null;
      result.isActive = expression.toLowerCase() === 'true';
    }
  }
  return result;
}

function assignments(sql) {
  const fields = {};
  for (const entry of splitSqlList(sql)) {
    const assignment = entry.match(/^(?:"([a-z_]+)"|([a-z_]+))\s*=\s*([\s\S]+)$/i);
    if (!assignment) return null;
    const [, quoted, unquoted, expression] = assignment;
    fields[quoted ?? unquoted.toLowerCase()] = expression;
  }
  return fields;
}

function conflictFields(sql, row) {
  if (sql === undefined || /^CONFLICT\s*\(\s*lookup_definition_id\s*,\s*value\s*\)\s+DO\s+NOTHING$/i.test(sql)) {
    return {};
  }
  const conflict = sql.match(/^CONFLICT\s*\(\s*lookup_definition_id\s*,\s*value\s*\)\s+DO\s+UPDATE\s+SET\s+([\s\S]+)$/i);
  if (!conflict || ['where', 'returning'].some((clause) => splitSqlList(conflict[1], clause).length > 1)) {
    return null;
  }
  const fields = assignments(conflict[1]);
  if (!fields || IDENTITY_COLUMNS.some((column) => column in fields)) return null;
  for (const field of Object.keys(fields)) {
    if (fields[field].toLowerCase() === `excluded.${field}`) fields[field] = row[field];
  }
  return catalogFields(fields);
}

function readInsert(prefix, body, file, roles) {
  const cte = prefix.match(new RegExp(String.raw`^WITH\s+(\w+)\s+AS\s*\(\s*${DEFINITION_QUERY}\s*\)$`, 'i'));
  if (prefix && !cte && !/^BEGIN$/i.test(prefix)) return false;
  const insert = body.match(/^\s*\(([^()]+)\)\s*([\s\S]+)$/);
  if (!insert) return false;
  const columns = splitSqlList(insert[1].toLowerCase());
  const [source, conflict, extra] = splitSqlList(insert[2], 'on conflict');
  if (extra || ![...IDENTITY_COLUMNS, 'label'].every((column) => columns.includes(column))) return false;

  const rows = insertRows(source, cte?.[1].toLowerCase());
  const changes = new Map();
  for (const row of rows) {
    if (row.length !== columns.length) return false;
    const fields = Object.fromEntries(columns.map((column, index) => [column, row[index]]));
    const category = stringLiteral(fields.lookup_definition_id);
    if (category !== undefined && category !== 'user_type') continue;
    if (category !== 'user_type' && !DEFINITION_ID.test(fields.lookup_definition_id)) return false;
    const key = stringLiteral(fields.value);
    const inserted = catalogFields(fields);
    const updated = conflictFields(conflict, fields);
    if (!KEY.test(key ?? '') || !inserted?.label || !updated) return false;
    const current = changes.get(key) ?? roles.get(key);
    changes.set(key, current ? { ...current, ...updated, file } : { ...inserted, file });
  }
  if (!changes.size) return false;
  for (const [key, role] of changes) roles.set(key, role);
  return true;
}

function whereRole(sql) {
  const conditions = splitSqlList(sql, 'and');
  const column = String.raw`(?:\w+\.)?`;
  const definition = new RegExp(String.raw`^${column}lookup_definition_id\s*=\s*([\s\S]+)$`, 'i');
  const value = new RegExp(String.raw`^${column}value\s*=\s*([\s\S]+)$`, 'i');
  const definitionIndex = conditions.findIndex((condition) => DEFINITION_ID.test(condition.match(definition)?.[1] ?? ''));
  if (definitionIndex < 0 || conditions.length !== 2) return undefined;
  const key = stringLiteral(conditions[1 - definitionIndex].match(value)?.[1] ?? '');
  return KEY.test(key ?? '') ? key : undefined;
}

function applyMutation(kind, prefix, body, file, roles) {
  const [beforeWhere, where, extra] = splitSqlList(body.trim(), 'where');
  const [beforeFrom, from] = splitSqlList(beforeWhere, 'from');
  const alias = /^(?:(?:AS\s+)?\w+)?$/i;
  let fields;
  if (kind === 'UPDATE') {
    const [target, set] = splitSqlList(beforeFrom, 'set');
    fields = set && alias.test(target) && assignments(set);
    if (!fields) return false;
    if (!CATALOG_COLUMNS.some((column) => column in fields)) return true;
    if (IDENTITY_COLUMNS.some((column) => column in fields)) return false;
  } else if (!alias.test(beforeWhere)) {
    return false;
  }
  if ((prefix && !/^BEGIN$/i.test(prefix)) || from || !where || extra) return false;
  const key = whereRole(where);
  if (!key || !roles.has(key)) return false;
  if (kind === 'UPDATE') {
    const updated = catalogFields(fields);
    if (!updated) return false;
    roles.set(key, { ...roles.get(key), ...updated, file });
  } else {
    roles.delete(key);
  }
  return true;
}

function isCandidate(sql) {
  return LOOKUP_VALUES.test(sql) && (USER_TYPE.test(sql) || MUTATION_WITHOUT_CATEGORY.test(sql));
}

function mightChangeUserTypes(kind, body, roles) {
  if (kind === 'INSERT') return false;
  if (kind === 'DELETE') return true;
  const [, where] = splitSqlList(body, 'where');
  return !where || /^true$/i.test(where) || lexSqlForIsolation(where).tokens.some(
    ({ type, literal }) => type === 'string' && roles.has(literal),
  );
}

function applyMigration(sql, file, roles, unparsed) {
  if (!isCandidate(sql)) return;
  for (const raw of splitStatements(sql)) {
    if (!isCandidate(raw)) continue;
    const { regions, tokens } = lexSqlForIsolation(raw);
    const statement = withoutComments(raw, regions);
    const execute = tokens.find(({ type, value }) => type === 'identifier' && value === 'execute');
    const literals = regions.filter(({ type }) => type === 'string' || type === 'dollar_body');
    const [write, anotherWrite] = [...statement.matchAll(WRITE)].filter(({ index }) =>
      (execute && execute.start < index) || !literals.some(({ start, end }) => start <= index && index < end),
    );
    if (!write) continue;
    const prefix = statement.slice(0, write.index).trim();
    const body = statement.slice(write.index + write[0].length).trim();
    const kind = write[1].split(/\s+/)[0].toUpperCase();
    if (!USER_TYPE.test(statement) && !mightChangeUserTypes(kind, body, roles)) continue;
    const parsed = !anotherWrite && (kind === 'INSERT'
      ? readInsert(prefix, body, file, roles)
      : applyMutation(kind, prefix, body, file, roles));
    if (!parsed) unparsed.push(`${file}: ${kind} ${statement.trim().replace(/\s+/g, ' ').slice(0, 180)}`);
  }
}

function activeRoles(roles) {
  return new Map([...roles].filter(([, role]) => role.isActive !== false && (role.status ?? 'active') === 'active'));
}

function readSeededUserTypes() {
  const roles = new Map();
  const unparsed = [];
  const files = fs.readdirSync(migrationsDir).filter((name) => name.endsWith('.sql')).sort();
  for (const file of files) {
    applyMigration(fs.readFileSync(path.join(migrationsDir, file), 'utf8'), file, roles, unparsed);
  }
  return { seeds: activeRoles(roles), unparsed };
}

const fixtureDefinition = "(SELECT id FROM public.lookup_definitions WHERE category = 'user_type')";
const fixtureSeed = `
  INSERT INTO public.lookup_values (lookup_definition_id, value, label)
  VALUES (${fixtureDefinition}, 'fixture_role', 'Fixture Role');
`;
const fixtureRole = `lookup_definition_id = ${fixtureDefinition} AND value = 'fixture_role'`;

function readFixture(...migrations) {
  const roles = new Map();
  const unparsed = [];
  migrations.forEach((sql, index) => applyMigration(sql, `fixture-${index + 1}.sql`, roles, unparsed));
  return { seeds: activeRoles(roles), unparsed };
}

describe('user_type lookup write parser (#2294)', () => {
  it.each([
    ['a computed category query', `INSERT INTO public.lookup_values (lookup_definition_id, value, label)
     SELECT id, 'fixture_role', $label$Unparsed; role$label$
     FROM public.lookup_definitions WHERE category IN ('user_type');`],
    ['a partly readable row list', `INSERT INTO public.lookup_values (lookup_definition_id, value, label)
     VALUES (${fixtureDefinition}, 'fixture_role', 'Fixture Role'),
            (${fixtureDefinition}, 'second_role', upper('Second Role'));`],
    ['a conditional SELECT', `INSERT INTO public.lookup_values (lookup_definition_id, value, label, description)
     SELECT v_user_type_definition_id, 'fixture_role', 'Fixture Role', NULL WHERE false;`],
  ])('rejects an insert using %s without applying any rows', (_shape, sql) => {
    const { seeds, unparsed } = readFixture(sql);
    expect(unparsed).toEqual([expect.stringContaining('fixture-1.sql: INSERT')]);
    expect(seeds.size).toBe(0);
  });

  it('applies literal label updates in migration and statement order', () => {
    const { seeds, unparsed } = readFixture(
      fixtureSeed,
      `UPDATE public.lookup_values SET label = 'Intermediate' WHERE ${fixtureRole};
       UPDATE public.lookup_values SET label = 'Fixture''s New Label' WHERE ${fixtureRole};`,
    );
    expect(unparsed).toEqual([]);
    expect(seeds.get('fixture_role')).toMatchObject({ label: "Fixture's New Label", file: 'fixture-2.sql' });
  });

  it.each(['is_active = false', "status = 'archived'"])('excludes a role deactivated by %s', (set) => {
    const { seeds, unparsed } = readFixture(fixtureSeed, `UPDATE public.lookup_values SET ${set} WHERE ${fixtureRole};`);
    expect(unparsed).toEqual([]);
    expect(seeds.has('fixture_role')).toBe(false);
  });

  it('reports an unreadable label update without applying it', () => {
    const { seeds, unparsed } = readFixture(
      fixtureSeed,
      `UPDATE public.lookup_values SET label = upper(label) WHERE ${fixtureRole};`,
    );
    expect(unparsed).toEqual([expect.stringContaining('fixture-2.sql: UPDATE')]);
    expect(seeds.get('fixture_role')?.label).toBe('Fixture Role');
  });

  it('removes a deleted role', () => {
    const { seeds, unparsed } = readFixture(fixtureSeed, `DELETE FROM public.lookup_values WHERE ${fixtureRole};`);
    expect(unparsed).toEqual([]);
    expect(seeds.has('fixture_role')).toBe(false);
  });

  it.each([
    ['an unconditional update', 'UPDATE', "UPDATE public.lookup_values SET label = 'Unknown Category'"],
    ['an update filtered by role value', 'UPDATE', "UPDATE public.lookup_values SET label = 'Unknown Category' WHERE value = 'fixture_role'"],
    ['an unconditional delete', 'DELETE', 'DELETE FROM public.lookup_values'],
  ])('reports %s with no role category filter', (_shape, kind, sql) => {
    const { unparsed } = readFixture(fixtureSeed, `${sql};`);
    expect(unparsed).toEqual([expect.stringContaining(`fixture-2.sql: ${kind}`)]);
  });

  it('ignores write keywords in a database comment', () => {
    const { unparsed } = readFixture("COMMENT ON TABLE public.lookup_values IS 'RPCs update lookup_values rows.';");
    expect(unparsed).toEqual([]);
  });

  it('reports a role write in dynamic SQL as unparsed', () => {
    const { seeds, unparsed } = readFixture(`DO $body$ BEGIN EXECUTE $sql$${fixtureSeed}$sql$; END $body$;`);
    expect(unparsed).toEqual([expect.stringContaining('fixture-1.sql: INSERT')]);
    expect(seeds.size).toBe(0);
  });
});

function readUserTypeCatalog(locale) {
  const messages = JSON.parse(fs.readFileSync(path.join(repoRoot, `packages/config/messages/${locale}.json`), 'utf8'));
  return messages.ui?.resourceDetail?.values?.user_type ?? {};
}

describe('user_type role names in the shared catalogs (#2261)', () => {
  const { seeds, unparsed } = readSeededUserTypes();
  const en = readUserTypeCatalog('en');
  const ar = readUserTypeCatalog('ar');

  it('reads every user_type lookup write in the migrations', () => {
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
