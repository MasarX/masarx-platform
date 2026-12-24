// imports-list.test.ts: which rows count as errors, and the file made from them.
import { describe, expect, it } from 'vitest';
import { importErrorsCsv, jobErrorRows, runErrorRows } from '../imports-list';

describe('runErrorRows', () => {
  it('keeps failed rows with their original values and leaves warnings out', () => {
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
      { row: '2', problem: 'Phone is too short', original: { Phone: '05', Name: 'A' } },
      { row: '3', problem: 'City not recognised', original: {} },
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
  it('puts the original columns first, quotes cells and stops formulas', () => {
    const csv = importErrorsCsv(
      [
        { row: '2', problem: 'Bad, phone', original: { Name: '=1+1', Phone: '+966500000000' } },
        { row: '3', problem: 'Empty', original: { Name: 'He said "hi"' } },
      ],
      { row: 'Row', problem: 'Problem' },
    );
    expect(csv.split('\n')).toEqual([
      'Name,Phone,Row,Problem',
      `'=1+1,+966500000000,2,"Bad, phone"`,
      '"He said ""hi""",,3,Empty',
    ]);
  });
});
