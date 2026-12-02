const { withMarketingLeadFixture } = require('../helpers/marketing-lead-fixture');

test('the Landing contact receipt identifies the saved form fields and attribution', async () => {
  await withMarketingLeadFixture(async ({ db, email, marker, origin, submit }) => {
    const payload = {
      organization_name: 'Synthetic Landing contact',
      company: 'Synthetic Landing contact',
      notes: marker,
      locale: 'en',
      page_url: `${origin}/?utm_campaign=${marker}`,
      marketing: { utm_campaign: marker },
    };
    const response = await submit(payload);
    expect(response.status).toBe(200);
    const receipt = await response.json();
    expect(receipt).toMatchObject({ ok: true, id: expect.any(String) });

    const { rows } = await db.query(
      `SELECT id, email, company, notes, locale, page_url, origin, marketing
         FROM public.marketing_demo_requests
        WHERE id = $1`,
      [receipt.id],
    );
    expect(rows).toEqual([{
      id: receipt.id,
      email,
      company: payload.company,
      notes: payload.notes,
      locale: payload.locale,
      page_url: payload.page_url,
      origin,
      marketing: payload.marketing,
    }]);
  });
});
