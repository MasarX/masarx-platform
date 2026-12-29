import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { types } from "node:util";
import { Worker } from "node:worker_threads";
import { Workbook } from "exceljs";
import JSZip from "jszip";
import { ImportLimitError, TABULAR_LIMITS, createTabularGuards } from "../../supabase/functions/resource-import-studio/upload-limits";

type ParsedWorkbook = { headers: string[]; rows: Array<Record<string, unknown>>; selectedSheet: string; visibleSheets: string[] };
type WorkerPayload = {
  format: "csv" | "xlsx";
  preferredSheet?: string | null;
  exceljsPath: string;
  jszipPath: string;
  limits: typeof TABULAR_LIMITS;
};
type WorkerMessage = ParsedWorkbook & { error?: string; status?: number; bytes?: ArrayBuffer };
type WorkerOutcome = { kind: "ok"; value: ParsedWorkbook } | { kind: "fallback"; bytes: ArrayBuffer };

const WORKER_TIMEOUT_MS = 10_000;
const MAX_OLD_GEN_MB = 256;
const MAX_YOUNG_GEN_MB = 16;
const MAX_SEMI_SPACE_MB = MAX_YOUNG_GEN_MB / 2;
const MAX_CHILD_OUTPUT_BYTES = 48 * 1024 * 1024;
const CHILD_ENV_ALLOWLIST = [
  "PATH", "Path", "SYSTEMROOT", "SystemRoot", "WINDIR", "COMSPEC", "ComSpec",
  "TMPDIR", "TEMP", "TMP", "TZ", "NODE_PATH", "ELECTRON_RUN_AS_NODE",
] as const;

let useBoundedChildProcess = false;

// Fixed code only: untrusted bytes travel as workerData or stdin, never as executable source.
const WORKER_SOURCE = String.raw`
const { parentPort, workerData, resourceLimits } = require('node:worker_threads');
(async () => {
  const send = (message, transfer) => {
    if (parentPort) parentPort.postMessage(message, transfer);
    else process.stdout.write(JSON.stringify(message));
  };
  try {
    // Host V8 flags (e.g. NODE_OPTIONS=--max-old-space-size=...) override Worker resourceLimits.
    // Hand bytes back from a Worker so the parent can re-run in a clean, bounded child process;
    // fail closed if even an isolated child process exceeds the bounded V8 heap ceiling.
    const heapLimit = require('node:v8').getHeapStatistics().heap_size_limit;
    const workerLimitsMissing = Boolean(parentPort) && (
      !resourceLimits
      || !(resourceLimits.maxOldGenerationSizeMb > 0 && resourceLimits.maxOldGenerationSizeMb <= 256)
      || !(resourceLimits.maxYoungGenerationSizeMb > 0 && resourceLimits.maxYoungGenerationSizeMb <= 16)
    );
    if (heapLimit > 288 * 1024 * 1024 || workerLimitsMissing) {
      if (parentPort && workerData && require('node:util').types.isArrayBuffer(workerData.bytes)) {
        send({ error: 'worker_heap_override', bytes: workerData.bytes }, [workerData.bytes]);
        return;
      }
      throw new Error('resource_limit');
    }
    const guards = (TABULAR_GUARDS_FACTORY)();
    let input = workerData;
    if (!parentPort) {
      console.log = () => {};
      console.info = () => {};
      const chunks = [];
      let total = 0;
      const maxInput = guards.TABULAR_LIMITS.fileBytes + 64 * 1024;
      for await (const chunk of process.stdin) {
        total += chunk.length;
        if (total > maxInput) throw new Error('resource_limit');
        chunks.push(chunk);
      }
      const raw = Buffer.concat(chunks, total);
      if (raw.length < 4) throw new Error('resource_limit');
      const metaLen = raw.readUInt32BE(0);
      if (metaLen < 2 || 4 + metaLen > raw.length) throw new Error('resource_limit');
      const meta = JSON.parse(raw.subarray(4, 4 + metaLen).toString('utf8'));
      const slice = raw.subarray(4 + metaLen);
      input = { ...meta, bytes: slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength) };
    }
    if (input.format === 'csv') {
      const parse = guards.parseBoundedCsv;
      const bytes = input.bytes;
      const matrix = await parse({ size: bytes.byteLength, stream: () => new Blob([bytes]).stream() });
      send({ ...guards.matrixToTabularData(matrix), selectedSheet: 'Sheet1', visibleSheets: ['Sheet1'] });
      return;
    }
    await guards.assertXlsxExpansionLimits(input.bytes, require(input.jszipPath));
    const { Workbook } = require(input.exceljsPath);
    const workbook = new Workbook();
    await workbook.xlsx.load(input.bytes);
    const visible = workbook.worksheets.filter(sheet => sheet.state === 'visible').map(sheet => sheet.name);
    const visibleSheets = visible.length ? visible : workbook.worksheets.map(sheet => sheet.name);
    const selectedSheet = visibleSheets.includes(input.preferredSheet) ? input.preferredSheet : visibleSheets[0];
    const sheet = workbook.getWorksheet(selectedSheet);
    if (!sheet) throw new Error('invalid');
    const rows = sheet.rowCount, columns = sheet.columnCount;
    const dimensions = guards.assertMatrixDimensions;
    dimensions(rows, columns);
    const matrix = [];
    for (let index = 1; index <= rows; index++) {
      const row = sheet.getRow(index);
      const count = Math.max(columns, row.actualCellCount, row.cellCount);
      dimensions(rows, count);
      const values = [];
      for (let col = 1; col <= count; col++) {
        const cell = row.getCell(col);
        const raw = cell.text || cell.value;
        const value = raw == null ? '' : raw instanceof Date ? raw.toISOString()
          : ['string', 'number', 'boolean'].includes(typeof raw) ? raw : String(raw);
        if (typeof value === 'string' && value.length > input.limits.cellLength) throw new Error('invalid');
        values.push(value);
      }
      while (values.length && String(values[values.length - 1] ?? '') === '') values.pop();
      if (values.length) matrix.push(values);
    }
    send({ ...guards.matrixToTabularData(matrix), selectedSheet, visibleSheets });
  } catch (error) {
    send({ error: error && typeof error.code === 'string' ? error.code : error && error.message === 'dimensions' ? 'import_dimensions' : 'import_resource_limit', status: error && error.status === 413 ? 413 : 422 });
  } finally { if (parentPort) parentPort.close(); }
})();
`;

function workerError(code = "import_resource_limit", status = 422) {
  const allowed = /^import_(?:dimensions|resource_limit|fileSize|expandedBytes|entries|rows|columns|cells|elements|cellLength|archive)$/;
  return new ImportLimitError(status === 413 ? 413 : 422, allowed.test(code) ? code : "import_resource_limit",
    "The workbook exceeds safe processing limits or is invalid. / ملف العمل غير صالح أو يتجاوز حدود المعالجة الآمنة.");
}

function isParsedWorkbook(message: unknown): message is ParsedWorkbook {
  const value = message as Partial<ParsedWorkbook> | null | undefined;
  return Boolean(
    value
    && Array.isArray(value.headers)
    && Array.isArray(value.rows)
    && Array.isArray(value.visibleSheets)
    && typeof value.selectedSheet === "string"
  );
}

function buildIsolatedChildEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { NODE_ENV: process.env.NODE_ENV, NODE_OPTIONS: "" };
  for (const key of CHILD_ENV_ALLOWLIST) {
    const value = process.env[key];
    if (typeof value === "string") env[key] = value;
  }
  return env;
}

function parseUploadInBoundedChild(
  source: string,
  bytes: ArrayBuffer,
  payload: WorkerPayload,
  timeoutMs: number,
): Promise<ParsedWorkbook> {
  if (timeoutMs <= 0) return Promise.reject(workerError());
  return new Promise<ParsedWorkbook>((resolve, reject) => {
    let settled = false;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(
        process.execPath,
        [`--max-old-space-size=${MAX_OLD_GEN_MB}`, `--max-semi-space-size=${MAX_SEMI_SPACE_MB}`, "-e", source],
        { env: buildIsolatedChildEnv(), stdio: ["pipe", "pipe", "ignore"] },
      );
    } catch {
      reject(workerError());
      return;
    }
    const killChild = () => {
      try {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      } catch {
        // Ignore already-exited child errors.
      }
      child.stdin?.destroy();
      child.stdout?.destroy();
    };
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const fail = (code?: string, status?: number) => finish(() => {
      killChild();
      reject(workerError(code, status));
    });
    const timer = setTimeout(() => fail(), timeoutMs);
    const chunks: Buffer[] = [];
    let outputBytes = 0;
    child.stdin?.on("error", () => {});
    child.stdout?.on("error", () => fail());
    child.stdout?.on("data", (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > MAX_CHILD_OUTPUT_BYTES) {
        fail();
        return;
      }
      chunks.push(chunk);
    });
    child.once("error", () => fail());
    child.once("close", (code, signal) => {
      if (settled) return;
      if (code !== 0 || signal !== null) {
        fail();
        return;
      }
      let message: WorkerMessage;
      try {
        message = JSON.parse(Buffer.concat(chunks, outputBytes).toString("utf8")) as WorkerMessage;
      } catch {
        fail();
        return;
      }
      if (message?.error) fail(message.error, message.status);
      else if (!isParsedWorkbook(message)) fail();
      else finish(() => resolve(message));
    });
    try {
      const meta = Buffer.from(JSON.stringify(payload), "utf8");
      const header = Buffer.allocUnsafe(4);
      header.writeUInt32BE(meta.length, 0);
      child.stdin?.write(header);
      child.stdin?.write(meta);
      child.stdin?.end(Buffer.from(bytes));
    } catch {
      fail();
    }
  });
}

export async function parseUploadInWorker(bytes: ArrayBuffer, format: "csv" | "xlsx", preferredSheet?: string | null): Promise<ParsedWorkbook> {
  // The static external import keeps ExcelJS and its dependencies in Next's deployment trace.
  if (typeof Workbook !== "function" || typeof JSZip.loadAsync !== "function") throw workerError();
  let source: string;
  let payload: WorkerPayload;
  try {
    const resolve = createRequire(`${process.cwd()}/package.json`).resolve;
    payload = { format, preferredSheet, exceljsPath: resolve("exceljs"), jszipPath: resolve("jszip"), limits: TABULAR_LIMITS };
    source = WORKER_SOURCE.replace("TABULAR_GUARDS_FACTORY", () => createTabularGuards.toString());
  } catch { throw workerError(); }

  const deadline = Date.now() + WORKER_TIMEOUT_MS;
  if (useBoundedChildProcess) {
    return parseUploadInBoundedChild(source, bytes, payload, WORKER_TIMEOUT_MS);
  }

  let worker: Worker;
  try {
    worker = new Worker(source, {
      eval: true, execArgv: [], env: { ...process.env, NODE_OPTIONS: "" },
      resourceLimits: { maxOldGenerationSizeMb: MAX_OLD_GEN_MB, maxYoungGenerationSizeMb: MAX_YOUNG_GEN_MB },
      workerData: { ...payload, bytes }, transferList: [bytes],
    });
  } catch { throw workerError(); }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let outcome: WorkerOutcome;
  try {
    outcome = await new Promise<WorkerOutcome>((resolve, reject) => {
      timer = setTimeout(() => reject(workerError()), WORKER_TIMEOUT_MS);
      worker.once("error", () => reject(workerError()));
      worker.once("exit", () => reject(workerError()));
      worker.once("message", (message: WorkerMessage) => {
        if (message?.error === "worker_heap_override") {
          if (types.isArrayBuffer(message.bytes)) resolve({ kind: "fallback", bytes: message.bytes });
          else reject(workerError());
        } else if (message?.error) reject(workerError(message.error, message.status));
        else if (!isParsedWorkbook(message)) reject(workerError());
        else resolve({ kind: "ok", value: message });
      });
    });
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }

  if (outcome.kind === "ok") return outcome.value;
  useBoundedChildProcess = true;
  return parseUploadInBoundedChild(source, outcome.bytes, payload, deadline - Date.now());
}
