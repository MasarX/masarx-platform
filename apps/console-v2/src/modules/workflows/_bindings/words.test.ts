import { describe, expect, it } from 'vitest';
import { englishT } from '@/lib/i18n';
import { bindingArea, byArea, conditionWords } from './words';

describe('binding words', () => {
  it('groups events by area and keeps unknown events visible', () => {
    expect(bindingArea('webhook.shipment.created')).toBe('orders');
    expect(bindingArea('shift.closed')).toBe('delivery');
    expect(bindingArea('warehouse.transfer.execute')).toBe('planning');
    expect(bindingArea('billing.closed')).toBe('other');
  });

  it('sorts by area, then event, then the rule that is tried first', () => {
    const rows = [
      { event: 'warehouse.x', priority: 1 },
      { event: 'shipment.x', priority: 5 },
      { event: 'shipment.x', priority: 20 },
    ];
    expect(rows.sort(byArea).map((row) => row.priority)).toEqual([20, 5, 1]);
  });

  it('reads conditions in words', () => {
    expect(conditionWords(null, englishT)).toBe('Always');
    expect(conditionWords({ driver_role: 'driver' }, englishT)).toBe('Driver role is driver');
    expect(conditionWords({ sender: 'a', city: 'b' }, englishT)).toBe('Sender is a and City is b');
    expect(conditionWords({ jsonlogic: { and: [] } }, englishT)).toBe('Custom condition');
  });
});
