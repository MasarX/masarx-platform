'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { sanitize, environmentSecrets, failureDetails } = require('./diagnostics.cjs');
const assert = require('node:assert/strict');
const TERMINATE_GRACE_MS = 5000;

function bounded(value, ceiling, label) {
  assert(Number.isSafeInteger(value) && value > 0 && value <= ceiling && value <= 2 ** 31 - 1,
    'Invalid or inflated deadline: ' + label);
  return value;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function retry(label, action, wait = sleep, { attempts = 2, retryable = () => false, quiet = false } = {}) {
  bounded(attempts, 3, 'retry attempts');
  for (let attempt = 1; ; attempt++) {
    try { return await action(attempt); }
    catch (error) {
      if (!quiet) console.error(`${label}: attempt ${attempt}/${attempts} failed: ${sanitize(error.message)}`);
      const classification = attempt < attempts && retryable(error);
      if (!classification) throw error;
      const delay = 5000 * 3 ** (attempt - 1);
      if (!quiet) console.log(`${label}: retrying (${classification}) after ${delay}ms`);
      await wait(delay);
    }
  }
}

// Read complete lines before redaction, including credentials split across pipe chunks.
function lines(consume) {
  let pending = '';
  return { push(chunk) {
    pending += chunk;
    const parts = pending.split(/\r\n|\r|\n/);
    pending = parts.pop();
    parts.forEach(consume);
  }, end() { if (pending) consume(pending); pending = ''; } };
}

function run(command, args, { env = process.env, timeout = 600000, quiet = false, printQuietFailure = true, logFile, logPrefix = '', includeStderr = false,
  active = () => ({}), onLine = () => false, idleMs = 0, idleMessage = () => 'No progress before deadline', subscribeProgress } = {}) {
  return new Promise((resolve, reject) => {
    bounded(timeout, 2 ** 31 - 1, 'process timeout');
    const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    const secrets = environmentSecrets(env);
    let stdout = ''; let stderr = ''; let combined = ''; let stopped; let idle; let killTimer;
    let diagnostic;
    const deadline = reason => {
      if (stopped) return;
      const { file, phase, job } = active();
      const clean = value => sanitize(value, secrets).replace(/[\r\n]/g, ' ').slice(0, 250);
      diagnostic = { job: clean(job || env.GITHUB_JOB || path.basename(command)),
        file: clean(file || (args[0]?.match(/^[\w./-]+\.[cm]?[jt]s$/) ? args[0] : 'unavailable')),
        phase: clean(phase || 'execution') };
      stop(reason + ' ' + JSON.stringify(diagnostic));
    };
    const stop = reason => {
      if (stopped) return;
      stopped = reason;
      clearTimeout(idle);
      const kill = signal => {
        try { if (process.platform === 'win32') child.kill(signal); else process.kill(-child.pid, signal); } catch {}
      };
      kill('SIGTERM');
      killTimer = setTimeout(() => kill('SIGKILL'), TERMINATE_GRACE_MS);
    };
    const touch = () => {
      if (!idleMs || stopped) return;
      clearTimeout(idle);
      const progressAt = Date.now();
      idle = setTimeout(() => deadline(idleMessage(Date.now() - progressAt)), idleMs);
    };
    const consume = line => {
      try { if (onLine(line)) touch(); } catch (error) { stop(error.message); }
      if (!quiet) {
        const clean = logPrefix + sanitize(line, secrets);
        console.log(clean);
        if (logFile) fs.appendFileSync(logFile, `${clean}\n`);
      }
    };
    const out = lines(consume); const err = lines(consume);
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', text => { stdout += text; if (includeStderr) combined += text; out.push(text); });
    child.stderr.on('data', text => { stderr += text; if (includeStderr) combined += text; err.push(text); });
    const timer = setTimeout(() => deadline(`Process exceeded ${timeout}ms`), timeout);
    touch();
    const unsubscribe = idleMs ? subscribeProgress?.(touch) : undefined;
    let launchError;
    child.on('error', error => { launchError = error; });
    child.on('close', (status, signal) => {
      unsubscribe?.(); out.end(); err.end();
      clearTimeout(timer); clearTimeout(idle); clearTimeout(killTimer);
      if (status !== 0 || launchError || stopped) {
        const error = new Error(sanitize(stopped || launchError?.message || `${path.basename(command)} ${args[0]} failed (exit ${status})`, secrets));
        error.failure = { ...failureDetails({ status, signal, error: launchError, stdout, stderr }, secrets),
          timeout: Boolean(diagnostic), ...(diagnostic && { active: diagnostic }), output: sanitize(`${stdout}\n${stderr}`, secrets) };
        // Quiet machine-readable output is still available, redacted and complete, on failure.
        if (quiet && printQuietFailure) console.error(error.failure.output);
        reject(error);
      } else resolve(includeStderr ? combined : stdout);
    });
  });
}

async function stage(report, name, action) {
  const start = Date.now();
  const entry = { name, startedAt: new Date(start).toISOString(), status: 'running' };
  report.stages.push(entry);
  console.log(`[${entry.startedAt}] START ${name}`);
  try { const result = await action(); entry.status = 'passed'; return result; }
  catch (error) { entry.status = 'failed'; throw error; }
  finally {
    entry.endedAt = new Date().toISOString(); entry.durationMs = Date.now() - start;
    console.log(`[${entry.endedAt}] END ${name}: ${entry.status}, ${(entry.durationMs / 1000).toFixed(3)}s`);
  }
}

function writeReport(file, report) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const table = report.stages.map(s => `| ${s.name} | ${s.startedAt} | ${s.endedAt} | ${(s.durationMs / 1000).toFixed(3)} | ${s.status} |`).join('\n');
    const { stages, failure, ...counts } = report;
    const html = value => sanitize(value).replace(/&/g, '&amp;').replace(/</g, '&lt;');
    const failureText = failure?.integrationSuite === undefined
      ? 'see the complete sanitized log and diagnostic artifact.' : failure.message;
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### ${report.shard ? `pgTAP ${report.shard}` : 'Database build'}\n\n| Stage | Start UTC | End UTC | Seconds | Result |\n|---|---|---|---:|---|\n${table}\n\n<pre>${html(JSON.stringify(counts, null, 2))}</pre>\n${failure ? `\nFailure: ${html(failureText)}\n` : ''}`);
  }
}

module.exports = { bounded, run, retry, stage, writeReport, lines, TERMINATE_GRACE_MS };
