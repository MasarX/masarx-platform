const { findPgNetRetirement } = require('../../../scripts/ci-hosted/renderer-upgrade-rehearsal.cjs');

describe('pg_net retirement rehearsal boundary', () => {
  test('finds the preceding SQL migration after the retirement is re-stamped', () => {
    const migration = '20270101131000_retire_pg_net_extension_v1.sql';
    expect(findPgNetRetirement([
      '20270101132000_later.sql',
      migration,
      '20270101130900_readme.md',
      '20270101130000_predecessor.sql',
    ])).toEqual({ migration, previousVersion: '20270101130000' });
  });

  test('uses the ordinary upgrade path when there is no retirement migration', () => {
    expect(findPgNetRetirement(['20270101130000_predecessor.sql'])).toBeUndefined();
  });

  test('rejects multiple retirement migrations', () => {
    expect(() => findPgNetRetirement([
      '20270101131000_retire_pg_net_extension_v1.sql',
      '20270101132000_retire_pg_net_extension_v1.sql',
    ])).toThrow('Multiple pg_net retirement migrations');
  });

  test('rejects a retirement migration without a predecessor', () => {
    expect(() => findPgNetRetirement(['20270101131000_retire_pg_net_extension_v1.sql']))
      .toThrow('pg_net retirement migration has no predecessor');
  });
});
