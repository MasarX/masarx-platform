const { measuredBoxes } = require('../integration/label/shipment-print-summary');

describe('shipment print benchmark summary', () => {
  test.each([1, 5])('reads %i boxes per shipment from the report', (boxes) => {
    expect(measuredBoxes({ config: { boxes_per_shipment: boxes } }, 'sample', boxes)).toBe(boxes);
  });

  test.each([
    [{}, 'missing'],
    [{ config: { boxes: 5 } }, 'missing'],
    [{ config: { boxes_per_shipment: null } }, 'missing'],
    [{ config: { boxes_per_shipment: 1 } }, '1'],
    [{ config: { boxes_per_shipment: '5' } }, '"5"'],
  ])('rejects an invalid scenario report %j', (report, actual) => {
    expect(() => measuredBoxes(report, 'multi-optimize', 5)).toThrow(
      `multi-optimize: expected config.boxes_per_shipment=5, received ${actual}`,
    );
  });
});
