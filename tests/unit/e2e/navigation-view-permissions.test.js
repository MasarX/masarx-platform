const fs = require("fs");
const path = require("path");

const source = fs.readFileSync(
  path.resolve(__dirname, "../../e2e/navigation-view-permissions.spec.ts"),
  "utf8",
);
const roleMatrixSource = fs.readFileSync(
  path.resolve(__dirname, "../../e2e/utils/role-matrix.ts"),
  "utf8",
);

test("view permission probes use the shared abortable capability scheduler", () => {
  expect(source).toContain('resolveCapabilityCandidates');
  expect(source).toContain('resolveUserByCapability');
  expect(source).not.toContain("async function resolveUserByCapability");
  expect(source.match(/fetchContext:\s*\(user, signal\)/g)).toHaveLength(2);
  expect(source).toMatch(/signal,\s*\n\s*\}\),/);
  expect(roleMatrixSource).toMatch(
    /rpcWithRetry<UiMe>\([\s\S]*?label: `ui_me_v1:\$\{email\}`,\s*signal,/,
  );
  expect(roleMatrixSource).toContain(
    "{ label: `ui_navigation_v1:${app}:${email}`, signal }",
  );
  expect(
    roleMatrixSource.match(
      /label: `ui_(?:read_registry|command_registry)_v1:\$\{email\}`,\s*signal,/g,
    ),
  ).toHaveLength(2);
});
