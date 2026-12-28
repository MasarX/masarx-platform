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
