// imports-list.test.ts: which rows count as errors, and the file made from them.
import { describe, expect, it } from 'vitest';
import { importErrorsCsv, jobErrorRows, runErrorRows } from '../imports-list';

describe('runErrorRows', () => {
  it('keeps failed rows without their contents and leaves warnings out', () => {
    expect(
      runErrorRows([
        { row_number: 1, execution_status: 'succeeded', diagnostics: [{ level: 'warn', message: 'Later' }] },
        {
          row_number: 2,
          execution_status: 'failed',
          diagnostics: [{ level: 'error', message: 'Phone is too short' }],
          original_row: { Phone: '05', Name: 'A' },
          mapped_row: { phone_e164: '05' },
        },
        { row_number: 3, execution_status: 'blocked', reason_messages: ['City not recognised'] },
      ]),
    ).toEqual([
      { row: '2', problem: 'Phone is too short' },
      { row: '3', problem: 'City not recognised' },
    ]);
  });
});

describe('jobErrorRows', () => {
  it('reads the sample errors a job recorded, and nothing when there are none', () => {
    expect(
      jobErrorRows({ sample_errors: [{ row: 14, field: 'phone_e164', reason: 'invalid_e164' }] }),
    ).toHaveLength(1);
    expect(jobErrorRows({ by_kind: { missing: 2 } })).toEqual([]);
    expect(jobErrorRows(null)).toEqual([]);
  });
});

describe('importErrorsCsv', () => {
  it('holds only the row and problem, quotes cells and stops formulas', () => {
    const problems = ['Bad, "phone"', '=1+1', '+966', '-2+3', '@SUM(A1)', ' =1', '\t=1', 'City - unknown'];
    const csv = importErrorsCsv(
      problems.map((problem, index) => ({ row: String(index + 1), problem })),
      { row: 'Row', problem: 'Problem' },
    );
    expect(csv.split('\n')).toEqual([
      'Row,Problem',
      '1,"Bad, ""phone"""',
      "2,'=1+1",
      "3,'+966",
      "4,'-2+3",
      "5,'@SUM(A1)",
      "6,' =1",
      "7,'\t=1",
      '8,City - unknown',
    ]);
  });
});
