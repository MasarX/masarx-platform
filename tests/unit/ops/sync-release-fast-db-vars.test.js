const {
  SOURCE_TO_TARGET_DB_VARIABLES,
  PUBLIC_RELEASE_FAST_DB_VARIABLES,
  FORBIDDEN_SECRET_VARIABLES,
  FORBIDDEN_ENV_SCOPED_REPO_VARIABLES,
  parseArgs,
  loadCompiledRegistry,
  resolveSourceEnvironmentPolicy,
  buildDesiredVariables,
  validateDesiredVariables,
  runSync,
} = require('../../../scripts/ops/ci/sync-release-fast-db-vars');
const { buildEnvPolicyMap } = require('../../../scripts/ops/ci/env-isolation-lint');

function buildRegistryAllowedVarFixture(envName) {
  const compiled = loadCompiledRegistry();
  const policy = buildEnvPolicyMap(compiled).get(envName);
  if (!policy) {
    throw new Error(`Missing policy for env "${envName}" in live deploy-surfaces.json`);
  }
  return policy.allowedVarsRaw.map((name) => ({
    name,
    value: `${envName}-${name.toLowerCase()}-value`,
  }));
}

describe('sync release-fast DB vars', () => {
  test('default command succeeds against a fixture derived from the live stg registry policy', () => {
    const defaultArgs = parseArgs([]);
    expect(defaultArgs.sourceEnv).toBe('stg');
    expect(defaultArgs.apply).toBe(false);

    const stgRecords = [
      ...buildRegistryAllowedVarFixture(defaultArgs.sourceEnv),
      { name: 'SUPABASE_DB_PASSWORD', value: 'secret-password' },
      { name: 'SUPABASE_SERVICE_ROLE_KEY', value: 'secret-service-role' },
      { name: 'IGNORED_OPTIONAL_VALUE', value: 'ignored' },
    ];

    const readEnvironmentVariablesFn = jest.fn(() => stgRecords);
    const syncVariablesFn = jest.fn();

    const { desired, sourcePolicy } = runSync({
      argv: [],
      resolveRepoSlugFn: () => 'MasarX/masarx-platform',
      readEnvironmentVariablesFn,
      syncVariablesFn,
    });

    expect(sourcePolicy.sourceEnv).toBe('stg');
    expect(readEnvironmentVariablesFn).toHaveBeenCalledWith({
      repo: 'MasarX/masarx-platform',
      sourceEnv: 'stg',
    });
    expect(syncVariablesFn).toHaveBeenCalledWith({
      repo: 'MasarX/masarx-platform',
      desired,
      apply: false,
    });

    expect(Array.from(desired.keys()).sort()).toEqual([...PUBLIC_RELEASE_FAST_DB_VARIABLES].sort());
    for (const { source, target } of SOURCE_TO_TARGET_DB_VARIABLES) {
      expect(desired.get(target)).toBe(`stg-${source.toLowerCase()}-value`);
    }
    for (const forbidden of [...FORBIDDEN_SECRET_VARIABLES, ...FORBIDDEN_ENV_SCOPED_REPO_VARIABLES]) {
      expect(desired.has(forbidden)).toBe(false);
    }
  });

  test('fails closed when a required source variable is missing from stg records', () => {
    const records = buildRegistryAllowedVarFixture('stg').filter(
      ({ name }) => name !== 'SUPABASE_PROJECT_REF',
    );

    const desired = buildDesiredVariables(records);

    expect(() => validateDesiredVariables(desired)).toThrow(/SUPABASE_PROJECT_ID.*SUPABASE_PROJECT_REF/);
  });

  test('rejects retired or zero-variable source environments against the live registry', () => {
    const compiled = loadCompiledRegistry();
    expect(() => resolveSourceEnvironmentPolicy('db-stg', compiled)).toThrow(/Unsupported source environment "db-stg"/);
    expect(() => resolveSourceEnvironmentPolicy('prod', compiled)).toThrow(/does not allow required source variable/);
  });

  test('refuses to sync secret-only or environment-scoped variables to repository level', () => {
    const desired = buildDesiredVariables(buildRegistryAllowedVarFixture('stg'));
    desired.set('SUPABASE_PROJECT_REF', 'leaked-ref');
    expect(() => validateDesiredVariables(desired)).toThrow(/environment-scoped variable\(s\).*SUPABASE_PROJECT_REF/);

    const desiredSecret = buildDesiredVariables(buildRegistryAllowedVarFixture('stg'));
    desiredSecret.set('SUPABASE_DB_PASSWORD', 'leaked-password');
    expect(() => validateDesiredVariables(desiredSecret)).toThrow(/secret-only variable\(s\).*SUPABASE_DB_PASSWORD/);
  });
});
