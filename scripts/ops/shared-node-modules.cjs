"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const STORE_ENV = "MASARX_NODE_MODULES_STORE";
const MARKER = ".masarx-shared-node-modules.json";
const LOCKFILE = "package-lock.json";
const DEFAULT_STORE_NAME = "masarx-node-modules";

function lockfileHash(root) {
  const file = path.join(root, LOCKFILE);
  if (!fs.existsSync(file))
    throw new Error(
      `Missing ${file}. Restore package-lock.json before preparing shared dependencies.`,
    );
  return crypto
    .createHash("sha256")
    .update(fs.readFileSync(file))
    .digest("hex");
}

function storeBase({
  env = process.env,
  home = os.homedir(),
  platform = process.platform,
} = {}) {
  if (env[STORE_ENV]) return path.resolve(env[STORE_ENV]);
  if (platform === "win32")
    return path.join(
      env.LOCALAPPDATA || path.join(home, "AppData", "Local"),
      DEFAULT_STORE_NAME,
    );
  return path.join(
    env.XDG_CACHE_HOME || path.join(home, ".cache"),
    DEFAULT_STORE_NAME,
  );
}

function variantKey({
  platform = process.platform,
  arch = process.arch,
  abi = process.versions.modules,
} = {}) {
  return `${platform}-${arch}-abi${abi}`;
}

function storePath(root, options = {}) {
  return path.join(storeBase(options), lockfileHash(root), variantKey(options));
}

function markerPath(root) {
  return path.join(root, "node_modules", MARKER);
}

function readMarker(root) {
  try {
    return JSON.parse(fs.readFileSync(markerPath(root), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error(`Cannot read ${markerPath(root)}: ${error.message}`);
  }
}

function isManaged(root) {
  const modules = path.join(root, "node_modules");
  try {
    const stat = fs.lstatSync(modules);
    return stat.isSymbolicLink() || Boolean(readMarker(root));
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function makeDirectoriesWritable(root) {
  let stat;
  try {
    stat = fs.lstatSync(root);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    fs.chmodSync(root, 0o755);
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory())
        makeDirectoriesWritable(path.join(root, entry.name));
    }
  }
}

function removeManagedModules(root) {
  const modules = path.join(root, "node_modules");
  let present = false;
  try {
    fs.lstatSync(modules);
    present = true;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (!present) return;
  if (!isManaged(root)) {
    throw new Error(
      `${modules} exists but is not managed by shared-node-modules. Remove it manually or use npm ci for the fallback install.`,
    );
  }
  makeDirectoriesWritable(modules);
  fs.rmSync(modules, { recursive: true, force: true });
}

function ensureDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") fs.chmodSync(directory, 0o700);
}

function readOnlyMode(mode, directory) {
  if (directory) return 0o555;
  return mode & 0o111 ? 0o555 : 0o444;
}

function freezeTree(root) {
  const entries = fs.readdirSync(root, { withFileTypes: true });
  for (const entry of entries) {
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) {
      freezeTree(target);
      fs.chmodSync(target, readOnlyMode(fs.statSync(target).mode, true));
    } else if (!entry.isSymbolicLink()) {
      fs.chmodSync(target, readOnlyMode(fs.statSync(target).mode, false));
    }
  }
  fs.chmodSync(root, readOnlyMode(fs.statSync(root).mode, true));
}

function writeMarker(root, marker) {
  const file = path.join(root, MARKER);
  fs.writeFileSync(file, `${JSON.stringify(marker, null, 2)}\n`, {
    mode: 0o444,
  });
  fs.chmodSync(file, 0o444);
}

function copyTree(source, destination, stats, checkoutRoot = null) {
  const sourceStat = fs.lstatSync(source);
  if (sourceStat.isSymbolicLink()) {
    const target = fs.readlinkSync(source);
    if (path.isAbsolute(target)) {
      throw new Error(
        `Refusing absolute dependency symlink ${source} -> ${target}. Reinstall dependencies in the current checkout.`,
      );
    }
    if (
      checkoutRoot &&
      !path
        .resolve(path.dirname(destination), target)
        .startsWith(`${checkoutRoot}${path.sep}`)
    ) {
      throw new Error(
        `Refusing dependency symlink outside the checkout ${source} -> ${target}. Reinstall dependencies in the current checkout.`,
      );
    }
    let linkType;
    if (process.platform === "win32") {
      try {
        linkType = fs
          .statSync(path.resolve(path.dirname(destination), target))
          .isDirectory()
          ? "junction"
          : "file";
      } catch {
        linkType = "file";
      }
    }
    try {
      fs.symlinkSync(target, destination, linkType);
    } catch (error) {
      if (
        process.platform === "win32" &&
        ["EACCES", "EPERM"].includes(error.code)
      ) {
        throw new Error(
          `Cannot recreate dependency symlink ${destination}. Enable Windows Developer Mode or use the regular npm ci fallback.`,
        );
      }
      throw error;
    }
    stats.symlinks += 1;
    return;
  }
  if (sourceStat.isDirectory()) {
    fs.mkdirSync(destination, { recursive: true, mode: 0o755 });
    for (const entry of fs.readdirSync(source))
      copyTree(
        path.join(source, entry),
        path.join(destination, entry),
        stats,
        checkoutRoot,
      );
    fs.chmodSync(destination, 0o555);
    return;
  }
  fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o755 });
  try {
    fs.linkSync(source, destination);
    stats.hardlinks += 1;
  } catch (error) {
    if (!["EXDEV", "EPERM", "EOPNOTSUPP", "ENOTSUP"].includes(error.code))
      throw error;
    fs.copyFileSync(source, destination);
    stats.copies += 1;
  }
  fs.chmodSync(destination, readOnlyMode(sourceStat.mode, false));
}

function materialize(root, source) {
  const destination = path.join(root, "node_modules");
  fs.mkdirSync(root, { recursive: true, mode: 0o755 });
  const stats = { hardlinks: 0, copies: 0, symlinks: 0 };
  copyTree(source, destination, stats, path.resolve(root));
  return stats;
}

function installWithGuard(
  root,
  { spawn = spawnSync, env = process.env, slotCommand } = {},
) {
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const args = ["ci", "--ignore-scripts", "--no-audit", "--no-fund"];
  const slot =
    process.env.T3_INSTALL_SLOT_HELD || env.T3_INSTALL_SLOT_HELD
      ? null
      : slotCommand || process.env.T3_TEST_SLOT || "t3-test-slot";
  const command =
    slot && (slotCommand || spawnSyncCommandAvailable(slot)) ? slot : npm;
  const commandArgs =
    command === npm ? args : ["--install", "--", npm, ...args];
  const result = spawn(command, commandArgs, {
    cwd: root,
    stdio: "inherit",
    env: { ...env, npm_config_cache: path.join(root, ".cache", "npm") },
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(
      `${command} ${commandArgs.join(" ")} failed with exit ${result.status}`,
    );
}

function spawnSyncCommandAvailable(command) {
  const probe = spawnSync(command, ["--help"], {
    stdio: "ignore",
    windowsHide: true,
  });
  return !probe.error;
}

function moveTree(source, destination) {
  try {
    fs.renameSync(source, destination);
    return;
  } catch (error) {
    if (error.code !== "EXDEV") throw error;
  }
  const stats = { hardlinks: 0, copies: 0, symlinks: 0 };
  copyTree(source, destination, stats);
  fs.rmSync(source, { recursive: true, force: true });
}

function acquireStoreLock(directory) {
  const lock = path.join(directory, ".install.lock");
  ensureDirectory(directory);
  const deadline = Date.now() + 10 * 60 * 1000;
  while (true) {
    try {
      const fd = fs.openSync(lock, "wx", 0o600);
      fs.writeFileSync(fd, `${process.pid}\n`);
      return () => {
        fs.closeSync(fd);
        fs.rmSync(lock, { force: true });
      };
    } catch (error) {
      if (error.code !== "EEXIST")
        throw new Error(
          `Cannot acquire shared dependency store lock ${lock}: ${error.message}`,
        );
      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out waiting for shared dependency store lock ${lock}. Remove it only after confirming no install is running.`,
        );
      }
      const wait = new Int32Array(new SharedArrayBuffer(4));
      Atomics.wait(wait, 0, 0, 100);
    }
  }
}

function prepare(root = process.cwd(), options = {}) {
  root = path.resolve(root);
  const hash = lockfileHash(root);
  const target = storePath(root, options);
  const modules = path.join(root, "node_modules");
  ensureDirectory(storeBase(options));
  ensureDirectory(path.dirname(target));

  let release = null;
  if (!fs.existsSync(target)) release = acquireStoreLock(path.dirname(target));
  try {
    if (fs.existsSync(target)) {
      const marker = JSON.parse(
        fs.readFileSync(path.join(target, MARKER), "utf8"),
      );
      if (
        marker.lockfileSha256 !== hash ||
        marker.variant !== variantKey(options)
      ) {
        throw new Error(
          `Shared dependency store ${target} has incompatible metadata. Remove it to invalidate the store.`,
        );
      }
    } else {
      if (fs.existsSync(modules) && !isManaged(root)) {
        throw new Error(
          `${modules} exists but is not managed by shared-node-modules. Remove it manually or run npm ci for the fallback install.`,
        );
      }
      if (fs.existsSync(modules)) removeManagedModules(root);
      installWithGuard(root, options);
      if (!fs.existsSync(modules))
        throw new Error(`npm ci completed without creating ${modules}.`);
      const staging = `${target}.staging-${process.pid}`;
      fs.rmSync(staging, { recursive: true, force: true });
      moveTree(modules, staging);
      writeMarker(staging, {
        format: 1,
        lockfileSha256: hash,
        variant: variantKey(options),
        createdAt: new Date().toISOString(),
      });
      freezeTree(staging);
      fs.renameSync(staging, target);
    }
  } finally {
    if (release) release();
  }

  if (fs.existsSync(modules)) removeManagedModules(root);
  const stats = materialize(root, target);
  return { hash, target, ...stats };
}

function status(root = process.cwd(), options = {}) {
  const hash = lockfileHash(path.resolve(root));
  const target = storePath(path.resolve(root), options);
  const marker = fs.existsSync(path.join(target, MARKER))
    ? JSON.parse(fs.readFileSync(path.join(target, MARKER), "utf8"))
    : null;
  return {
    root: path.resolve(root),
    hash,
    target,
    storeExists: Boolean(marker),
    marker,
    worktreeManaged: isManaged(path.resolve(root)),
  };
}

function usage() {
  console.log(
    "Usage: node scripts/ops/shared-node-modules.cjs [--status|--prepare] [--root DIR] [--store DIR]",
  );
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const rootIndex = args.indexOf("--root");
  const root = rootIndex >= 0 ? args[rootIndex + 1] : process.cwd();
  const storeIndex = args.indexOf("--store");
  const env =
    storeIndex >= 0
      ? { ...process.env, [STORE_ENV]: args[storeIndex + 1] }
      : process.env;
  if (args.includes("--help")) usage();
  else if (args.includes("--status"))
    console.log(JSON.stringify(status(root, { env }), null, 2));
  else {
    const result = prepare(root, { env });
    console.log(
      `Shared node_modules ready at ${result.target} (${result.hardlinks} hardlinks, ${result.copies} copies, ${result.symlinks} symlinks).`,
    );
  }
}

module.exports = {
  DEFAULT_STORE_NAME,
  LOCKFILE,
  MARKER,
  STORE_ENV,
  copyTree,
  installWithGuard,
  isManaged,
  lockfileHash,
  materialize,
  prepare,
  readMarker,
  status,
  storeBase,
  storePath,
  variantKey,
};
