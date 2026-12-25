const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

test('Console V2 pickup windows round-trip the organization time zone and reject skipped clock times', () => {
  const helpers = pathToFileURL(path.resolve(__dirname, '../../../apps/console-v2/src/lib/date-input.ts'));
  const script = `
    import { zonedDateTimeInputToUtc, dateTimeInputValueInZone } from ${JSON.stringify(helpers.href)};
    const zone = 'America/New_York';
    const local = dateTimeInputValueInZone(new Date('2026-04-25T14:00:00Z'), zone);
    console.log(JSON.stringify({
      local,
      utc: zonedDateTimeInputToUtc(local, zone),
      skipped: zonedDateTimeInputToUtc('2026-03-08T02:30', zone),
      missing: zonedDateTimeInputToUtc('', zone),
    }));
  `;

  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, TZ: 'Asia/Riyadh' },
    encoding: 'utf8',
  });

  expect(JSON.parse(output)).toEqual({
    local: '2026-04-25T10:00',
    utc: '2026-04-25T14:00:00.000Z',
    skipped: null,
    missing: null,
  });
});
