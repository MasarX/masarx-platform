const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { assertDisposableCiDatabaseTarget, DISPOSABLE_VOLUME_PATTERN } = require('../../../scripts/ci-hosted/db-ephemeral.cjs');
const run = promisify(execFile);

// Restrict direct observation and fault injection to the disposable CLI stack.
function assertHostedStorage() {
  const { DATABASE_URL } = process.env;
  assertDisposableCiDatabaseTarget(DATABASE_URL, Number(new URL(DATABASE_URL).port));
  const { WORKSPACE_NAME: project, TEST_FIXTURE_MUTATION_MODE: mode, DOCKER_HOST } = process.env;
  if (mode !== 'local' || !project?.startsWith('hosted-') || !DISPOSABLE_VOLUME_PATTERN.test('supabase_db_' + project)
    || (DOCKER_HOST && !DOCKER_HOST.startsWith('unix://'))) throw new Error('Disposable hosted Storage required');
  return project;
}

function storageFile(job, version) {
  const project = assertHostedStorage();
  const uuid = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
  if (!uuid.test(job) || !uuid.test(version)) throw new Error('Expected an isolated hosted Storage version');
  return async action => {
    const { stdout } = await run('docker', ['inspect', '--type=container', '--format={{.Id}}', 'supabase_storage_' + project], { timeout: 5000 });
    const container = stdout.trim();
    assert.match(container, /^[a-f0-9]{64}$/);
    await run('docker', ['exec', container, 'node', '-e', `
    const fs = require('node:fs');
    const assert = require('node:assert/strict');
    const [action, job, version] = process.argv.slice(1);
    const env = process.env;
    assert.equal(env.STORAGE_BACKEND, 'file');
    assert.equal(env.GLOBAL_S3_BUCKET, 'stub');
    assert.equal(env.TENANT_ID, 'stub');
    const root = env.STORAGE_FILE_BACKEND_PATH || env.FILE_STORAGE_BACKEND_PATH;
    assert.ok(root === '/mnt' || root === '/var/lib/storage');
    assert.ok(fs.lstatSync(root).isDirectory());
    assert.notEqual(env.TUS_USE_FILE_VERSION_SEPARATOR, 'true');
    const dir = root + '/stub/stub/platform-exports/platform-exports/' + job + '/export.json';
    const saved = dir + '.saved';
    const payload = dir + '/' + version;
    const companion = payload + '.json';
    const marker = JSON.stringify({ synthetic: version });
    if (action === 'observe') {
      assert.equal(fs.realpathSync(payload), payload);
      assert.ok(fs.lstatSync(payload).isFile());
    } else if (action === 'seed') {
      assert.equal(fs.realpathSync(payload), payload);
      fs.writeFileSync(companion, marker, { flag: 'wx' });
    } else if (action === 'clear') {
      assert.equal(fs.realpathSync(companion), companion);
      assert.equal(fs.readFileSync(companion, 'utf8'), marker);
      fs.unlinkSync(companion);
    } else if (action === 'block') {
      // Force ENOTDIR while preserving the original bytes and xattrs.
      assert.equal(fs.realpathSync(dir), dir);
      assert.deepEqual(fs.readdirSync(dir), [version]);
      assert.ok(fs.lstatSync(dir + '/' + version).isFile() && !fs.existsSync(saved));
      fs.renameSync(dir, saved);
      try { fs.writeFileSync(dir, version, { flag: 'wx' }); }
      catch (error) { fs.renameSync(saved, dir); throw error; }
    } else if (action === 'restore') {
      assert.equal(fs.readFileSync(dir, 'utf8'), version);
      assert.equal(fs.realpathSync(saved), saved);
      fs.unlinkSync(dir);
      fs.renameSync(saved, dir);
    } else {
      assert.throws(() => fs.lstatSync(payload), { code: 'ENOENT' });
      if (action === 'retained') assert.equal(fs.readFileSync(companion, 'utf8'), marker);
      else {
        assert.equal(action, 'absent');
        assert.throws(() => fs.lstatSync(companion), { code: 'ENOENT' });
        assert.throws(() => fs.lstatSync(saved), { code: 'ENOENT' });
        try { assert.deepEqual(fs.readdirSync(dir), []); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
    }
  `, action, job, version], { timeout: 5000 });
    return container;
  };
}

// Record observations only after inspecting the exact version in the same
// disposable backend. The production worker has no access to this journal.
async function recordObservation(db, job, event, action) {
  assertHostedStorage();
  const target = new URL(process.env.DATABASE_URL);
  assert.equal(db.host, target.hostname);
  assert.equal(db.port, Number(target.port));
  assert.equal(db.database, target.pathname.slice(1));
  const { rows: [row] } = await db.query(`SELECT j.upload_object_id AS id, j.upload_object_version AS version,
    public.platform_export_key_v1(j.id) AS key, j.storage_deleted_at IS NOT NULL AS deleted
    FROM public.platform_export_jobs j WHERE j.id=$1 AND j.upload_object_id IS NOT NULL`, [job]);
  assert.ok(row);
  assert.equal(row.deleted, action === 'absent');
  const backend = await storageFile(job, row.version)(action);
  const metadata = { backend: 'file', backend_id: backend, bucket: 'platform-exports', key: row.key,
    object_id: row.id, version: row.version, companion: row.version + '.json' };
  const { rowCount } = await db.query(`INSERT INTO public.platform_export_job_events(job_id,event_type,metadata,created_at)
    SELECT j.id,$2::text,$3::jsonb,clock_timestamp() FROM public.platform_export_jobs j
    WHERE j.id=$1 AND j.upload_object_id=$4 AND j.upload_object_version=$5
      AND (j.storage_deleted_at IS NOT NULL)=$6
      AND NOT EXISTS (SELECT FROM public.platform_export_job_events WHERE job_id=j.id AND event_type=$2)
      AND CASE WHEN $6 THEN NOT EXISTS (SELECT FROM storage.objects WHERE bucket_id='platform-exports' AND name=$7)
        AND EXISTS (SELECT FROM public.platform_export_job_events WHERE job_id=j.id
          AND event_type='storage_version_observed' AND metadata=$3)
      ELSE EXISTS (SELECT FROM storage.objects WHERE id=$4 AND version=$5 AND bucket_id='platform-exports' AND name=$7) END`,
  [job, event, metadata, row.id, row.version, row.deleted, row.key]);
  if (!rowCount) {
    const existing = await db.query('SELECT metadata=$3 AS matched FROM public.platform_export_job_events WHERE job_id=$1 AND event_type=$2',
      [job, event, metadata]);
    assert.equal(existing.rowCount, 1);
    assert.equal(existing.rows[0].matched, true);
  }
}

const observeExportUpload = (db, job) => recordObservation(db, job, 'storage_version_observed', 'observe');
const verifyExportAbsence = (db, job) => recordObservation(db, job, 'storage_absence_verified', 'absent');
module.exports = { assertHostedStorage, storageFile, observeExportUpload, verifyExportAbsence };
