import { readFileSync } from 'node:fs';

import { test, type Page } from '@playwright/test';
import { Client } from 'pg';

import { dispatchShipment } from './console';
import { deliverShipment } from './driver';
import { apps } from './apps';
import { createShipment } from './sender';
import { trackShipment } from './tracking';

type Account = { email: string; password: string; name: string };
type Tenant = {
  organizationId: string;
  sender: Account;
  operator: Account;
  driver: Account;
  recipient: { id: string; name: string; phone: string };
};

const language = process.env.JOURNEY_LOCALE as 'en' | 'ar';
const address = {
  en: { line1: 'King Fahd Road 12', city: 'Riyadh' },
  ar: { line1: 'طريق الملك فهد 12', city: 'الرياض' },
}[language];

/**
 * The Portal form does not ask who receives the shipment, and no Console screen can add it later.
 * Public tracking needs that phone number, so the test adds it here. Fill it in on the form once it exists.
 */
async function addRecipient(tenant: Tenant, trackingNumber: string) {
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try {
    const { rowCount } = await db.query(
      'UPDATE public.shipments SET recipient_id = $1 WHERE organization_id = $2 AND tracking_number = $3',
      [tenant.recipient.id, tenant.organizationId, trackingNumber],
    );
    if (rowCount !== 1) throw new Error('The new shipment was not found');
  } finally {
    await db.end();
  }
}

test(`one shipment goes from sender to customer (${language})`, async ({ browser }) => {
  const tenant = (JSON.parse(readFileSync(process.env.JOURNEY_FIXTURE_FILE!, 'utf8')) as Record<string, Tenant>)[language];
  const phoneLast3 = tenant.recipient.phone.slice(-3);
  // Routes are planned from noon, and the new tenant's services start now, so plan for the day after tomorrow.
  const day = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);

  /** Each person uses their own browser, so no sign-in or saved setting carries over. */
  async function as<T>(step: string, phone: boolean, act: (page: Page) => Promise<T>) {
    return test.step(step, async () => {
      const context = await browser.newContext(phone
        ? { viewport: { width: 390, height: 844 }, hasTouch: true, permissions: ['camera'] }
        : { viewport: { width: 1440, height: 900 } });
      try {
        return await act(await context.newPage());
      } finally {
        await context.close();
      }
    });
  }

  const trackingNumber = await as('Sender creates the shipment', false, (page) =>
    createShipment(page, { baseURL: apps.portal, language, sender: tenant.sender, reference: `ORD-${Date.now()}`, address }));
  await addRecipient(tenant, trackingNumber);
  await as('Customer sees it is pending', true, (page) =>
    trackShipment(page, { baseURL: apps.landing, language, trackingNumber, phoneLast3, status: 'pending' }));
  await as('Operator plans the route and assigns the driver', false, (page) =>
    dispatchShipment(page, {
      baseURL: apps.console, language, operator: tenant.operator, trackingNumber, driverName: tenant.driver.name, day,
    }));
  await as('Driver delivers with a photo and a signature', true, (page) =>
    deliverShipment(page, {
      baseURL: apps.driver, language, driver: tenant.driver, trackingNumber, recipientName: tenant.recipient.name,
      onTheRoad: () => as('Customer sees it is out for delivery', true, (customerPage) =>
        trackShipment(customerPage, { baseURL: apps.landing, language, trackingNumber, phoneLast3, status: 'out_for_delivery' })),
    }));
  await as('Customer sees the delivery and its proof', true, (page) =>
    trackShipment(page, { baseURL: apps.landing, language, trackingNumber, phoneLast3, status: 'delivered' }));
});
