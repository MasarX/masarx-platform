const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const ts = require('typescript');
const { Workbook } = require('exceljs');

const root = path.resolve(__dirname, '../..');
function loadWorker(Worker, spawn) {
  const cache = new Map();
  function load(file) {
    const absolute = path.resolve(root, file);
    if (cache.has(absolute)) return cache.get(absolute);
    const mod = { exports: {} }; cache.set(absolute, mod.exports);
    const source = ts.transpileModule(fs.readFileSync(absolute, 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
    }).outputText;
    vm.runInNewContext(source, { module: mod, exports: mod.exports, process, setTimeout, clearTimeout,
      require: (name) => name.includes('upload-limits') ? load('supabase/functions/resource-import-studio/upload-limits.ts')
        : name === 'node:worker_threads' && Worker ? { Worker }
          : name === 'node:child_process' && spawn ? { spawn } : require(name),
    });
    return mod.exports;
  }
  return load('apps/shared/resource-import-worker.ts').parseUploadInWorker;
}
const arrayBuffer = (buffer) => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
class FakeWorker extends EventEmitter {
  constructor(source, options) { super(); this.source = source; this.options = options; FakeWorker.current = this; FakeWorker.count += 1; }
  terminate = jest.fn(async () => 0);
}
FakeWorker.count = 0;
class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.stdin = new PassThrough();
    this.stdout = new PassThrough();
    this.exitCode = null;
    this.signalCode = null;
    this.kill = jest.fn((signal) => { this.signalCode = signal || 'SIGKILL'; return true; });
  }
}
const flushMicrotasks = async () => {
  for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
};
beforeEach(() => { FakeWorker.count = 0; });
afterEach(() => { jest.useRealTimers(); });

test('real worker preserves visible-sheet selection and parsed cell values', async () => {
  const workbook = new Workbook(); workbook.addWorksheet('Hidden', { state: 'hidden' }).addRow(['skip']);
  const sheet = workbook.addWorksheet('Visible'); sheet.addRow(['id', 'quantity']); sheet.addRow(['id-1', 7]);
  const result = await loadWorker()(arrayBuffer(await workbook.xlsx.writeBuffer()), 'xlsx', 'Hidden');
  expect(result).toEqual({ selectedSheet: 'Visible', visibleSheets: ['Visible'], headers: ['id', 'quantity'], rows: [{ id: 'id-1', quantity: '7' }] });
});

test('real worker matrix backstop rejects sparse dimensions before conversion', async () => {
  const workbook = new Workbook(); workbook.addWorksheet('Data').getCell('A10001').value = 'far';
  await expect(loadWorker()(arrayBuffer(await workbook.xlsx.writeBuffer()), 'xlsx')).rejects.toMatchObject({ status: 422, code: 'import_dimensions' });
});

test('worker has a fixed heap limit, data-only transfer and is terminated after success', async () => {
  const parse = loadWorker(FakeWorker); const bytes = new ArrayBuffer(1); const result = parse(bytes, 'xlsx', 'Data');
  const worker = FakeWorker.current;
  expect(worker.options.resourceLimits).toEqual({ maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 16 });
  expect(worker.options.execArgv).toEqual([]);
  expect(worker.options.env.NODE_OPTIONS).toBe('');
  expect(worker.options.transferList).toEqual([bytes]);
  expect(worker.options.workerData.bytes).toBe(bytes);
  expect(worker.source).not.toContain('untrusted-marker');
  const value = { headers: ['id'], rows: [], selectedSheet: 'Data', visibleSheets: ['Data'] };
  worker.emit('message', value); await expect(result).resolves.toEqual(value);
  expect(worker.terminate).toHaveBeenCalledTimes(1);
});

test('10-second timeout terminates the worker and returns a localized safe error', async () => {
  jest.useFakeTimers(); const result = loadWorker(FakeWorker)(new ArrayBuffer(1), 'xlsx');
  const rejection = expect(result).rejects.toMatchObject({ status: 422, code: 'import_resource_limit', message: expect.stringMatching(/[\u0600-\u06ff]/) });
  await jest.advanceTimersByTimeAsync(10_000); await rejection;
  expect(FakeWorker.current.terminate).toHaveBeenCalledTimes(1);
  expect(jest.getTimerCount()).toBe(0);
});

test.each(['error', 'exit'])('worker %s including heap exhaustion fails closed and cleans up', async (event) => {
  const result = loadWorker(FakeWorker)(new ArrayBuffer(1), 'xlsx');
  FakeWorker.current.emit(event, event === 'error' ? new Error('ERR_WORKER_OUT_OF_MEMORY: private-stack') : 1);
  await expect(result).rejects.toMatchObject({ status: 422, code: 'import_resource_limit' });
  expect(FakeWorker.current.terminate).toHaveBeenCalledTimes(1);
});

test('host V8 heap overrides isolate valid CSV and XLSX parsing in a bounded child while preserving limits', async () => {
  const { execFileSync } = require('node:child_process');
  const workbook = new Workbook();
  const sheet = workbook.addWorksheet('Shipments');
  sheet.addRow(['id', 'qty']); sheet.addRow(['S-1', 7]);
  const validXlsx = Buffer.from(await workbook.xlsx.writeBuffer()).toString('base64');
  const sparse = new Workbook(); sparse.addWorksheet('Data').getCell('A10001').value = 'far';
  const sparseXlsx = Buffer.from(await sparse.xlsx.writeBuffer()).toString('base64');
  const script = `const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),ts=require('typescript');
    const root=${JSON.stringify(root)};
    ${loadWorker.toString()}
    const ab=(b)=>b.buffer.slice(b.byteOffset,b.byteOffset+b.byteLength);
    (async () => {
      const parse = loadWorker();
      const csv = await parse(ab(Buffer.from('reference_number,recipient_name\\r\\nREF-1,Ali\\r\\nREF-2,Sara\\r\\n')), 'csv');
      const xlsx = await parse(ab(Buffer.from(${JSON.stringify(validXlsx)}, 'base64')), 'xlsx');
      let sparseCode = 'none';
      try { await parse(ab(Buffer.from(${JSON.stringify(sparseXlsx)}, 'base64')), 'xlsx'); } catch (e) { sparseCode = e.code; }
      console.log(JSON.stringify({ csv, xlsx, sparseCode }));
    })().catch((e) => { console.error(e); process.exit(1); });`;

  for (const [args, extraEnv] of [
    [['--max-old-space-size=512', '-e', script], {}],
    [['-e', script], { NODE_OPTIONS: '--max-old-space-size=16384' }],
  ]) {
    const out = JSON.parse(execFileSync(process.execPath, args, {
      cwd: root, encoding: 'utf8', timeout: 15000, env: { ...process.env, ...extraEnv },
    }).trim());
    expect(out.csv).toEqual({
      selectedSheet: 'Sheet1', visibleSheets: ['Sheet1'],
      headers: ['reference_number', 'recipient_name'],
      rows: [{ reference_number: 'REF-1', recipient_name: 'Ali' }, { reference_number: 'REF-2', recipient_name: 'Sara' }],
    });
    expect(out.xlsx).toEqual({
      selectedSheet: 'Shipments', visibleSheets: ['Shipments'],
      headers: ['id', 'qty'], rows: [{ id: 'S-1', qty: '7' }],
    });
    expect(out.sparseCode).toBe('import_dimensions');
  }
});

test('isolated child mode fails closed before reading input if V8 heap limit still exceeds 288 MB', () => {
  const { execFileSync } = require('node:child_process');
  const parse = loadWorker(FakeWorker);
  const pending = parse(new ArrayBuffer(1), 'csv');
  const worker = FakeWorker.current;
  const workerSource = worker.source;
  worker.emit('message', { headers: ['id'], rows: [], selectedSheet: 'Sheet1', visibleSheets: ['Sheet1'] });
  const out = execFileSync(process.execPath, ['--max-old-space-size=512', '-e', workerSource], {
    cwd: root, encoding: 'utf8', timeout: 15000, env: { ...process.env, NODE_OPTIONS: '' },
  }).trim();
  expect(JSON.parse(out)).toEqual({ error: 'import_resource_limit', status: 422 });
  return expect(pending).resolves.toBeDefined();
});

test('worker heap override fallback spawns a bounded least-privilege child and caches child mode', async () => {
  const children = [];
  const spawn = jest.fn(() => { const child = new FakeChild(); children.push(child); return child; });
  const prevSecret = process.env.SUPABASE_SERVICE_ROLE_KEY;
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'synthetic-secret-must-not-leak';
  try {
    const parse = loadWorker(FakeWorker, spawn);
    const bytes = arrayBuffer(Buffer.from('id\n1\n'));
    const first = parse(bytes, 'csv');
    const worker = FakeWorker.current;
    worker.emit('message', { error: 'worker_heap_override', bytes });
    await flushMicrotasks();

    expect(worker.terminate).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledTimes(1);
    const [execPath, args, opts] = spawn.mock.calls[0];
    expect(execPath).toBe(process.execPath);
    expect(args.slice(0, 3)).toEqual(['--max-old-space-size=256', '--max-semi-space-size=8', '-e']);
    expect(opts.stdio).toEqual(['pipe', 'pipe', 'ignore']);
    expect(opts.env.NODE_OPTIONS).toBe('');
    expect(opts.env.SUPABASE_SERVICE_ROLE_KEY).toBeUndefined();

    const value = { headers: ['id'], rows: [{ id: '1' }], selectedSheet: 'Sheet1', visibleSheets: ['Sheet1'] };
    children[0].stdout.end(JSON.stringify(value));
    children[0].emit('close', 0, null);
    await expect(first).resolves.toEqual(value);

    // Second call skips Worker and goes straight to the bounded child process.
    const second = parse(arrayBuffer(Buffer.from('id\n2\n')), 'csv');
    expect(FakeWorker.count).toBe(1);
    expect(spawn).toHaveBeenCalledTimes(2);
    children[1].stdout.end(JSON.stringify(value));
    children[1].emit('close', 0, null);
    await expect(second).resolves.toEqual(value);
  } finally {
    if (prevSecret === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = prevSecret;
  }
});

test('bounded child fallback fails closed on timeout, OOM abort, malformed override, or oversized stdout', async () => {
  // Malformed worker_heap_override without ArrayBuffer fails closed without spawning.
  const spawnNoop = jest.fn();
  const parseBadOverride = loadWorker(FakeWorker, spawnNoop);
  const badOverride = parseBadOverride(new ArrayBuffer(1), 'csv');
  FakeWorker.current.emit('message', { error: 'worker_heap_override', bytes: 'not-a-buffer' });
  await expect(badOverride).rejects.toMatchObject({ status: 422, code: 'import_resource_limit' });
  expect(spawnNoop).not.toHaveBeenCalled();

  // Child OOM abort (SIGABRT) fails closed.
  let activeChild;
  const parseAbort = loadWorker(FakeWorker, jest.fn(() => { activeChild = new FakeChild(); return activeChild; }));
  const abortBuf = new ArrayBuffer(1);
  const abortRun = parseAbort(abortBuf, 'csv');
  FakeWorker.current.emit('message', { error: 'worker_heap_override', bytes: abortBuf });
  await flushMicrotasks();
  activeChild.emit('close', null, 'SIGABRT');
  await expect(abortRun).rejects.toMatchObject({ status: 422, code: 'import_resource_limit' });

  // Child timeout kills with SIGKILL and clears timers.
  jest.useFakeTimers();
  let hungChild;
  const parseTimeout = loadWorker(FakeWorker, jest.fn(() => { hungChild = new FakeChild(); return hungChild; }));
  const timeoutBuf = new ArrayBuffer(1);
  const timeoutRun = parseTimeout(timeoutBuf, 'csv');
  const timeoutExpect = expect(timeoutRun).rejects.toMatchObject({ status: 422, code: 'import_resource_limit' });
  FakeWorker.current.emit('message', { error: 'worker_heap_override', bytes: timeoutBuf });
  await flushMicrotasks();
  await jest.advanceTimersByTimeAsync(10_000);
  await timeoutExpect;
  expect(hungChild.kill).toHaveBeenCalledWith('SIGKILL');
  expect(jest.getTimerCount()).toBe(0);
  jest.useRealTimers();

  // Oversized child stdout fails closed and kills the child.
  let floodChild;
  const parseFlood = loadWorker(FakeWorker, jest.fn(() => { floodChild = new FakeChild(); return floodChild; }));
  const floodBuf = new ArrayBuffer(1);
  const floodRun = parseFlood(floodBuf, 'csv');
  FakeWorker.current.emit('message', { error: 'worker_heap_override', bytes: floodBuf });
  await flushMicrotasks();
  floodChild.stdout.emit('data', Buffer.alloc(1));
  floodChild.stdout.emit('data', { length: 48 * 1024 * 1024 });
  await expect(floodRun).rejects.toMatchObject({ status: 422, code: 'import_resource_limit' });
  expect(floodChild.kill).toHaveBeenCalledWith('SIGKILL');
});

test('real CSV worker uses the canonical streaming parser for quotes and values', async () => {
  const buffer = Buffer.from('id,note\r\n1,"one\nline"\r\n2,"a""b"\r\n');
  await expect(loadWorker()(arrayBuffer(buffer), 'csv')).resolves.toEqual({
    selectedSheet: 'Sheet1', visibleSheets: ['Sheet1'], headers: ['id', 'note'], rows: [{ id: '1', note: 'one\nline' }, { id: '2', note: 'a"b' }],
  });
});

test('shared strings cannot amplify the worker output beyond its bounded message', async () => {
  const workbook = new Workbook(); const sheet = workbook.addWorksheet('Data'); sheet.addRow(['id']);
  const value = 'x'.repeat(32767);
  for (let row = 0; row < 256; row++) sheet.addRow([value]);
  await expect(loadWorker()(arrayBuffer(await workbook.xlsx.writeBuffer()), 'xlsx'))
    .rejects.toMatchObject({ status: 422, code: 'import_resource_limit' });
});
