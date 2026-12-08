'use strict';
const { setTimeout: delay } = require('node:timers/promises');

// Migration replays pause pg_cron launches so no scheduled job runs beside later migration DDL.
async function waitForCronPause(db, wait = delay) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const result = await db.query("SELECT setting, context FROM pg_settings WHERE name = 'cron.launch_active_jobs'");
    const setting = result.rows[0];
    if (setting?.context !== 'sighup') throw new Error('Missing reloadable pg_cron launch control');
    if (setting.setting === 'off') return;
    if (attempt < 19) await wait(250);
  }
  throw new Error('pg_cron did not acknowledge the launch pause');
}

module.exports = { waitForCronPause };
