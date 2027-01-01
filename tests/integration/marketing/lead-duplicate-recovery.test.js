const { Client } = require('pg');
const { withMarketingLeadFixture } = require('../helpers/marketing-lead-fixture');

test('the public lead route recovers follow-up for an existing contact without a task', async () => {
  await withMarketingLeadFixture(async ({ db, email, submit }) => {
    const { rows: [lead] } = await db.query(
      `SELECT public.marketing_demo_request_create_v1(
         $1, $2, p_turnstile_verified => TRUE
       ) AS receipt`,
      [email, 'Synthetic contact without a follow-up'],
    );
    const leadId = lead.receipt.id;
    if (lead.receipt.ok !== true || !leadId) throw new Error('Could not create the synthetic demo request');

    const response = await submit({ company: 'Synthetic contact recovery' });
    expect(response.status).toBe(200);
    const receipt = await response.json();
    expect(receipt).toEqual({
      ok: true,
      id: expect.any(String),
    });
    expect(receipt.id).not.toBe(leadId);
    expect(receipt.deduped).toBeUndefined();
    expect(receipt.task_id).toBeUndefined();
    expect(receipt.dispatch_id).toBeUndefined();
    const { rows } = await db.query(
      `SELECT task.id AS task_id, dispatch.id AS dispatch_id
         FROM public.tasks AS task
         JOIN public.workflow_binding_dispatches AS dispatch
           ON dispatch.resource_type = task.resource_type AND dispatch.resource_id = task.resource_id
        WHERE task.resource_type = 'marketing_lead_request'
          AND task.resource_id = $1 AND dispatch.outcome = 'completed'`,
      [leadId],
    );
    expect(rows).toEqual([{ task_id: expect.any(String), dispatch_id: expect.any(String) }]);
  });
});

test.each(['closure', 'reopening'])('first lead review serializes with a sibling task, %s first', async (first) => {
  await withMarketingLeadFixture(async ({ db, email }) => {
    const waiter = new Client({ connectionString: process.env.DATABASE_URL });
    await waiter.connect();
    let pending;
    try {
      await db.query('BEGIN');
      await db.query(`SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true)`);
      const { rows: [{ lead }] } = await db.query(
        `SELECT public.marketing_lead_request_create_v1($1, 'Synthetic review', p_turnstile_verified => TRUE) AS lead`,
        [email],
      );
      expect(lead.ok).toBe(true);
      const { rows: [task] } = await db.query(
        `UPDATE public.tasks SET status = 'completed', completed_at = now(), version = version + 1
          WHERE id = $1 RETURNING organization_id, version`, [lead.task_id],
      );
      const { rows: [sibling] } = await db.query(
        `INSERT INTO public.tasks (organization_id, task_type_id, resource_type, resource_id, priority, status, completed_at)
         SELECT organization_id, task_type_id, resource_type, resource_id, priority, status, completed_at
           FROM public.tasks WHERE id = $1 RETURNING id`, [lead.task_id],
      );
      const { rows: [demo] } = await db.query(
        'SELECT retention_revision, retention_review_org_id FROM public.marketing_demo_requests WHERE id = $1', [lead.id],
      );
      expect(demo.retention_review_org_id).toBeNull();
      await db.query('COMMIT');

      const close = (session) => session.query(
        "SELECT public.record_demo_disposition_v1($1, $2, $3, $4, $5, 'converted')",
        [task.organization_id, lead.id, lead.task_id, task.version, demo.retention_revision],
      );
      const reopen = (session) => session.query(
        "UPDATE public.tasks SET status = 'open', completed_at = NULL, version = version + 1 WHERE id = $1", [sibling.id],
      );
      const closingFirst = first === 'closure';
      await db.query('BEGIN');
      await waiter.query("SET statement_timeout = '6s'");
      await (closingFirst ? close : reopen)(db);
      if (closingFirst) {
        const { rows } = await db.query(
          'SELECT retention_closed_at IS NOT NULL AS closed FROM public.marketing_demo_requests WHERE id = $1', [lead.id],
        );
        expect(rows).toEqual([{ closed: true }]);
      }
      pending = Promise.allSettled([(closingFirst ? reopen : close)(waiter)]);
      const deadline = performance.now() + 5000;
      let blocked = false;
      while (!blocked && performance.now() < deadline) {
        const { rows: [lock] } = await db.query(
          'SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS blocked', [waiter.processID],
        );
        blocked = lock.blocked;
      }
      expect(blocked).toBe(true);
      await db.query('COMMIT');
      const [result] = await pending;
      if (closingFirst) {
        expect(result).toMatchObject({ status: 'fulfilled', value: { rowCount: 1 } });
      } else {
        expect(result).toMatchObject({
          status: 'rejected', reason: { code: '55000', message: 'Lead review incomplete or inconsistent' },
        });
      }
      const { rows } = await db.query(
        `SELECT d.retention_closed_at, d.retention_outcome, t.status FROM public.marketing_demo_requests d
           JOIN public.tasks t ON t.resource_id = d.id WHERE d.id = $1 AND t.id = $2`, [lead.id, sibling.id],
      );
      expect(rows).toEqual([{
        retention_closed_at: null, retention_outcome: closingFirst ? 'converted' : null, status: 'open',
      }]);
    } finally {
      await db.query('ROLLBACK');
      await pending;
      await waiter.end();
    }
  });
});
