const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const shared = require("../../../scripts/ops/shared-node-modules.cjs");

test("keys the store by lockfile SHA-256 and the native runtime variant", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "masarx-shared-deps-"));
  fs.writeFileSync(
    path.join(root, "package-lock.json"),
    '{"lockfileVersion":3}\n',
  );
  const expected = crypto
    .createHash("sha256")
    .update(fs.readFileSync(path.join(root, "package-lock.json")))
    .digest("hex");
  const hash = shared.lockfileHash(root);
  expect(hash).toBe(expected);
  expect(
    shared.storePath(root, {
      env: { MASARX_NODE_MODULES_STORE: "/tmp/store" },
    }),
  ).toContain(`/tmp/store/${expected}/`);
  expect(shared.variantKey()).toMatch(
    new RegExp(`^${process.platform}-${process.arch}-abi`),
  );
  fs.rmSync(root, { recursive: true, force: true });
});

test("materializes hardlinks and preserves relative workspace symlinks", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "masarx-shared-deps-"));
  const source = path.join(root, "store");
  const destination = path.join(root, "checkout", "node_modules");
  fs.mkdirSync(path.join(source, "@masarx"), { recursive: true });
  fs.writeFileSync(path.join(source, "tool.js"), "fixture");
  fs.symlinkSync(
    "../../packages/config",
    path.join(source, "@masarx", "config"),
  );
  const result = shared.materialize(path.dirname(destination), source);
  expect(result.hardlinks).toBe(1);
  expect(fs.readFileSync(path.join(destination, "tool.js"), "utf8")).toBe(
    "fixture",
  );
  expect(fs.readlinkSync(path.join(destination, "@masarx", "config"))).toBe(
    "../../packages/config",
  );
  expect(fs.statSync(path.join(source, "tool.js")).ino).toBe(
    fs.statSync(path.join(destination, "tool.js")).ino,
  );
  expect(() =>
    fs.writeFileSync(path.join(destination, "tool.js"), "changed"),
  ).toThrow();
});

test("refreshes a managed read-only view without changing the shared store", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "masarx-shared-deps-"));
  const store = path.join(root, "store");
  const env = { MASARX_NODE_MODULES_STORE: store };
  fs.writeFileSync(
    path.join(root, "package-lock.json"),
    '{"lockfileVersion":3}\n',
  );
  const target = shared.storePath(root, { env });
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(
    path.join(target, shared.MARKER),
    JSON.stringify({
      format: 1,
      lockfileSha256: shared.lockfileHash(root),
      variant: shared.variantKey(),
    }),
  );
  fs.writeFileSync(path.join(target, "tool.js"), "fixture");
  shared.prepare(root, { env });
  expect(
    fs.readFileSync(path.join(root, "node_modules", "tool.js"), "utf8"),
  ).toBe("fixture");
  shared.prepare(root, { env });
  expect(
    fs.readFileSync(path.join(root, "node_modules", "tool.js"), "utf8"),
  ).toBe("fixture");
});

test("uses the Infra install-slot contract before npm ci when available", () => {
  const calls = [];
  shared.installWithGuard("/tmp/masarx-fixture", {
    env: { T3_INSTALL_SLOT_HELD: "1" },
    spawn(command, args, options) {
      calls.push({ command, args, options });
      return { status: 0 };
    },
  });
  expect(calls).toHaveLength(1);
  expect(calls[0].command).toMatch(/npm(?:\.cmd)?$/);
  expect(calls[0].args).toEqual([
    "ci",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
  ]);
  expect(calls[0].options.cwd).toBe("/tmp/masarx-fixture");
  expect(calls[0].options.env.npm_config_cache).toBe(
    "/tmp/masarx-fixture/.cache/npm",
  );
});

test("rejects absolute symlinks because they cannot be shared safely", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "masarx-shared-deps-"));
  const source = path.join(root, "store");
  fs.mkdirSync(source, { recursive: true });
  fs.symlinkSync("/tmp/outside", path.join(source, "unsafe"));
  expect(() => shared.materialize(root, source)).toThrow(
    /absolute dependency symlink/,
  );
  fs.unlinkSync(path.join(source, "unsafe"));
  fs.symlinkSync("../../../../outside", path.join(source, "unsafe"));
  expect(() => shared.materialize(root, source)).toThrow(
    /outside the checkout/,
  );
  fs.rmSync(root, { recursive: true, force: true });
});
