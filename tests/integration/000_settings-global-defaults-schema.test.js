const { Client } = require('pg');
const Ajv = require('ajv');
const Ajv2020 = require('ajv/dist/2020');
const addFormats = require('ajv-formats');

test('validates every required global settings default against its registered schema version', async () => {
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) throw new Error('DATABASE_URL is required for the settings schema contract');
  const client = new Client({ connectionString });
  const options = { strict: false, allErrors: true, allowUnionTypes: true, addUsedSchema: false };
  const draft07 = addFormats(new Ajv(options));
  const draft2020 = addFormats(new Ajv2020(options));

  await client.connect();
  try {
    const { rows } = await client.query(`
      SELECT registry.category, settings.cached_value, versions.schema_version, schemas.schema
      FROM public.settings_category_registry AS registry
      LEFT JOIN public.settings AS settings
        ON settings.category = registry.category
       AND settings.scope_type = 'global'
       AND settings.scope_id IS NULL
      LEFT JOIN public.settings_versions AS versions
        ON versions.id = settings.settings_version_id
       AND versions.scope_hash = settings.scope_hash
       AND versions.category = settings.category
      LEFT JOIN public.schema_registry AS schemas
        ON schemas.category = registry.category
       AND schemas.version = versions.schema_version
      WHERE registry.requires_global_default
      ORDER BY registry.category
    `);
    expect(rows.length).toBeGreaterThan(0);

    const failures = [];
    for (const { category, cached_value: value, schema_version: version, schema } of rows) {
      if (version == null || schema == null) {
        failures.push(`${category}: missing global default or its schema version`);
        continue;
      }
      const dialect = schema.$schema?.includes('draft/2020-12') ? draft2020 : draft07;
      const validate = dialect.compile(schema);
      if (!validate(value)) {
        const details = validate.errors.map(error => `${error.instancePath || '/'} ${error.message}`);
        failures.push(`${category}@${version}: ${details.join(', ')}`);
      }
    }
    expect(failures).toEqual([]);
  } finally {
    await client.end();
  }
});
