function measuredBoxes(report, label, requested) {
  const measured = report?.config?.boxes_per_shipment;
  if (measured == null || measured !== requested) {
    const actual = measured == null ? 'missing' : JSON.stringify(measured);
    throw new Error(`${label}: expected config.boxes_per_shipment=${requested}, received ${actual}`);
  }
  return measured;
}

module.exports = { measuredBoxes };
