const { randomUUID } = require('node:crypto');
const { Client } = require('pg');

test('shows the newest command dashboard display value after rollup backfill', async () => {
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) throw new Error('DATABASE_URL is required for the command dashboard contract');
  const client = new Client({ connectionString });
  const organization = randomUUID();
  const backfilled = `kpi-backfilled-${randomUUID()}`;
  const awaitingBackfill = `kpi-awaiting-${randomUUID()}`;
  const readDashboard = `
    SELECT kpi_key, display_value::float8 AS display_value
    FROM public.command_dashboard_kpi_rollup_directory_v1
    WHERE organization_id = $1 AND kpi_key = ANY($2::text[])
    ORDER BY kpi_key
  `;
  const dashboardParams = [organization, [awaitingBackfill, backfilled]];

  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(`
      INSERT INTO public.organizations (id, name, slug, billing_status)
      VALUES ($1, 'Synthetic command dashboard', $2, 'active')
    `, [organization, `kpi-${organization}`]);
    await client.query(`
      INSERT INTO public.kpi_definitions (organization_id, key, name, definition)
      SELECT $1, key, 'Synthetic KPI', '{"group":"command_center"}'
      FROM unnest($2::text[]) AS keys(key)
    `, dashboardParams);

    const before = await client.query(readDashboard, dashboardParams);
    expect(before.rows).toEqual([
      { kpi_key: awaitingBackfill, display_value: null },
      { kpi_key: backfilled, display_value: null },
    ]);

    await client.query(`
      INSERT INTO public.kpi_rollups_daily (organization_id, kpi_key, day, dimensions, value_num)
      VALUES ($1, $2, current_date, '{"surface":"command_dashboard"}', 7.25),
             ($1, $2, current_date - 1, '{"surface":"command_dashboard"}', 4)
    `, [organization, backfilled]);

    const after = await client.query(readDashboard, dashboardParams);
    expect(after.rows).toEqual([
      { kpi_key: awaitingBackfill, display_value: null },
      { kpi_key: backfilled, display_value: 7.25 },
    ]);
  } finally {
    try {
      await client.query('ROLLBACK');
    } finally {
      await client.end();
    }
  }
});
