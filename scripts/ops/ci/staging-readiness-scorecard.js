"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { parseFlagArgs } = require("../../utils/cli-args");
const { applyParsedEnv, readEnvFile } = require("../../utils/env-file");
const { checkStagingEnv } = require("../../deploy/check-stg-env.cjs");

const CANDIDATE_REF =
  /^refs\/tags\/v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)-rc\.[1-9]\d*$/;
const REQUIRED_FILES = [
  "DELIVERY.md",
  ".github/workflows/main.yml",
  "scripts/deploy/check-stg-env.cjs",
  "scripts/deploy/require-production-preflight.cjs",
  "scripts/deploy/stg-health.cjs",
  "scripts/deploy/stg-backup-restore.sh",
];
const REQUIRED_MAIN_WORKFLOW_JOBS = [
  "stg-admit",
  "stg-database",
  "stg-rollback",
  "stg-backup-restore",
  "production-preflight",
];

function requiredFileCheck(root) {
  const missing = REQUIRED_FILES.filter(
    (file) => !fs.existsSync(path.join(root, file)),
  );
  const backup = path.join(root, "scripts/deploy/stg-backup-restore.sh");
  const backupSource = fs.existsSync(backup)
    ? fs.readFileSync(backup, "utf8")
    : "";
  if (
    !missing.includes("scripts/deploy/stg-backup-restore.sh") &&
    (!backupSource.startsWith("#!/usr/bin/env bash") ||
      !backupSource.includes("set -euo pipefail"))
  ) {
    return {
      status: "FAIL",
      detail: "stg backup rehearsal must use bash strict mode",
    };
  }
  if (missing.length)
    return { status: "FAIL", detail: `missing=${missing.join(",")}` };
  const mainWorkflow = fs.readFileSync(
    path.join(root, ".github/workflows/main.yml"),
    "utf8",
  );
  const missingJobs = REQUIRED_MAIN_WORKFLOW_JOBS.filter(
    (job) => !new RegExp(`^  ${job}:`, "m").test(mainWorkflow),
  );
  if (missingJobs.length) {
    return {
      status: "FAIL",
      detail: `missing_main_workflow_jobs=${missingJobs.join(",")}`,
    };
  }
  return { status: "PASS", detail: `files=${REQUIRED_FILES.length}` };
}

function candidateCheck(env) {
  const ref = String(env.GITHUB_REF || "").trim();
  const sha = String(env.GITHUB_SHA || "").trim();
  const refName = String(env.GITHUB_REF_NAME || "").trim();
  const problems = [];
  if (!CANDIDATE_REF.test(ref))
    problems.push("GITHUB_REF must be a vX.Y.Z-rc.N tag ref");
  if (!/^[a-f0-9]{40}$/.test(sha))
    problems.push("GITHUB_SHA must be a full commit SHA");
  if (refName && ref !== `refs/tags/${refName}`)
    problems.push("GITHUB_REF_NAME must match GITHUB_REF");
  return problems.length
    ? { status: "FAIL", detail: problems.join("; ") }
    : {
        status: "PASS",
        detail: `candidate=${refName || ref.replace(/^refs\/tags\//, "")}`,
      };
}

function safeSettingName(problem) {
  const match = String(problem).match(/^([A-Z][A-Z0-9_]*):/);
  return match ? match[1] : "staging configuration";
}

async function environmentCheck(env) {
  try {
    const result = await checkStagingEnv(env);
    if (result.problems.length) {
      const settings = [
        ...new Set(result.problems.map(safeSettingName)),
      ].sort();
      return {
        status: "FAIL",
        detail: `invalid_settings=${settings.join(",")}`,
      };
    }
    return {
      status: "PASS",
      detail: `optional_origins_unchecked=${result.unchecked.length ? result.unchecked.join(",") : "none"}`,
    };
  } catch {
    return {
      status: "FAIL",
      detail: "staging environment could not be checked",
    };
  }
}

async function runScorecard({
  root = process.cwd(),
  env = process.env,
  offline = false,
  requireCandidate = false,
} = {}) {
  const checks = [{ name: "repository_contract", ...requiredFileCheck(root) }];

  if (offline) {
    checks.push({
      name: "staging_environment",
      status: "SKIP",
      detail: "offline mode",
    });
    checks.push({
      name: "release_candidate_binding",
      status: "SKIP",
      detail: "offline mode",
    });
  } else {
    checks.push({
      name: "staging_environment",
      ...(await environmentCheck(env)),
    });
    checks.push({
      name: "release_candidate_binding",
      ...(requireCandidate
        ? candidateCheck(env)
        : { status: "SKIP", detail: "candidate binding not requested" }),
    });
  }

  return {
    ok: checks.every((check) => check.status !== "FAIL"),
    checks,
  };
}

function printScorecard(scorecard, format) {
  if (format === "json") {
    process.stdout.write(`${JSON.stringify(scorecard, null, 2)}\n`);
    return;
  }
  for (const check of scorecard.checks) {
    console.log(
      `staging_readiness_check=${check.name} status=${check.status} detail=${check.detail}`,
    );
  }
  console.log(`staging_readiness_scorecard=${scorecard.ok ? "pass" : "fail"}`);
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const flags = parseFlagArgs(argv);
  const root = path.resolve(String(flags.root || process.cwd()));
  const runtimeEnv = { ...env };
  if (flags["env-file"]) {
    const parsed = readEnvFile(path.resolve(String(flags["env-file"])));
    if (!parsed) throw new Error("Unable to read --env-file");
    applyParsedEnv(parsed, { env: runtimeEnv });
  }
  const scorecard = await runScorecard({
    root,
    env: runtimeEnv,
    offline: Boolean(flags.offline),
    requireCandidate: Boolean(flags["require-candidate"]),
  });
  printScorecard(
    scorecard,
    String(flags.format || "").toLowerCase() === "json" ? "json" : "text",
  );
  if (!scorecard.ok) process.exitCode = 1;
  return scorecard;
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`staging_readiness_scorecard=fail ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  CANDIDATE_REF,
  REQUIRED_FILES,
  candidateCheck,
  environmentCheck,
  requiredFileCheck,
  runScorecard,
};
