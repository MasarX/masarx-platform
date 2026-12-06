const fs = require('fs');
const os = require('os');
const path = require('path');

const { upsertEnvFileValues } = require('../../../scripts/utils/env-file');

test('upsertEnvFileValues updates managed keys and preserves unrelated content', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'masarx-env-file-'));
  const envFile = path.join(tempDir, 'preview.env');

  try {
    fs.writeFileSync(envFile, 'DATABASE_URL=old-dsn\nOTHER_KEY=keep-me\n', 'utf8');

    const changed = upsertEnvFileValues(envFile, {
      DATABASE_URL: 'new-dsn',
      PG_CONN_STRING: 'new-dsn',
      DATABASE_URL_SELECTED_DSN_NAME: 'DATABASE_URL_DIRECT+hostaddr',
    });

    expect(changed).toBe(true);
    expect(fs.readFileSync(envFile, 'utf8')).toBe(
      [
        'DATABASE_URL=new-dsn',
        'OTHER_KEY=keep-me',
        '',
        'PG_CONN_STRING=new-dsn',
        'DATABASE_URL_SELECTED_DSN_NAME=DATABASE_URL_DIRECT+hostaddr',
        '',
      ].join('\n'),
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
