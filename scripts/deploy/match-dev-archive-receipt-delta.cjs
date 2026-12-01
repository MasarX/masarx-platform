const approved = require('../../config/deploy/dev-archive-receipt-delta.json');

function matchesDevArchiveReceiptDelta(report) {
  const remaining = new Set(approved.map(row => JSON.stringify(row)));
  const delta = report?.delta;
  return report?.seal_valid === true && Array.isArray(delta) && delta.length === remaining.size &&
    delta.every(row => row?.direction === 'missing' && row.object_kind === 'relation' &&
      row.exists === true && row.column === null &&
      remaining.delete(JSON.stringify([row.object, row.privilege])));
}

if (require.main === module) {
  try {
    console.log(matchesDevArchiveReceiptDelta(JSON.parse(process.env.EXECUTOR_PLAN_REPORT)));
  } catch {
    console.log(false);
  }
}

module.exports = { matchesDevArchiveReceiptDelta };
