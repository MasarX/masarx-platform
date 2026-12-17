const {
  parseArgs,
  loadCompiledRegistry,
  resolveStageTarget,
  buildMigrationPlan,
  validateMigrationPlan,
  executeMigrationPlan,
} = require('../../../scripts/ops/migrate-deploy-env-vars');

const STALE_REMOVED_KEYS = [
  'SUPABASE_PROJECT_ID',
  'SUPABASE_URL',
  'SUPABASE_ANON_KEY',
  'SUPABASE_REGION',
  'SUPABASE_ORG_ID',
  'SUPABASE_POOLER_HOST',
  'SUPABASE_POOLER_PORT',
  'EDGE_REQUIRE_DB_JWT',
  'PROD_DEPLOY_GUARD',
];

describe('migrate-deploy-env-vars', () => {
  const compiled = loadCompiledRegistry();

  test('parseArgs defaults to dry-run on dev and stg without prod', () => {
    expect(parseArgs([])).toEqual({
      repo: '',
      projectPrefix: '',
      config: '',
      envs: ['dev', 'stg'],
      dryRun: true,
      deleteSecrets: false,
    });
    expect(parseArgs(['--envs', 'dev', '--apply', '--delete-secrets'])).toMatchObject({
      envs: ['dev'],
      dryRun: false,
      deleteSecrets: true,
    });
  });

  test('builds and validates policy-allowed planned writes for dev and stg without stale keys', async () => {
    const getApiKeysFn = jest.fn(async (ref) => ({ anon: `anon-key-for-${ref}` }));
    const projects = [
      { name: 'fixture-dev', ref: 'devrefabcdefghijklmn' },
      { name: 'fixture-stg', ref: 'stgrefabcdefghijklmn' },
    ];

    const plan = await buildMigrationPlan({
      envs: ['dev', 'stg'],
      projectPrefix: 'fixture',
      projects,
      token: 'synthetic-token',
      compiled,
      deleteSecrets: true,
      getApiKeysFn,
    });

    expect(plan).toEqual([
      {
        stage: 'dev',
        ghEnvName: 'dev',
        variables: [
          { key: 'SUPABASE_PROJECT_REF', value: 'devrefabcdefghijklmn' },
          { key: 'NEXT_PUBLIC_SUPABASE_URL', value: 'https://devrefabcdefghijklmn.supabase.co' },
          { key: 'NEXT_PUBLIC_SUPABASE_ANON_KEY', value: 'anon-key-for-devrefabcdefghijklmn' },
        ],
        deleteSecrets: [
          'SUPABASE_PROJECT_REF',
          'NEXT_PUBLIC_SUPABASE_URL',
          'NEXT_PUBLIC_SUPABASE_ANON_KEY',
        ],
      },
      {
        stage: 'stg',
        ghEnvName: 'stg',
        variables: [
          { key: 'SUPABASE_PROJECT_REF', value: 'stgrefabcdefghijklmn' },
          { key: 'NEXT_PUBLIC_SUPABASE_URL', value: 'https://stgrefabcdefghijklmn.supabase.co' },
          { key: 'NEXT_PUBLIC_SUPABASE_ANON_KEY', value: 'anon-key-for-stgrefabcdefghijklmn' },
          { key: 'DEPLOY_TARGET_ENV', value: 'stg' },
        ],
        deleteSecrets: [
          'SUPABASE_PROJECT_REF',
          'NEXT_PUBLIC_SUPABASE_URL',
          'NEXT_PUBLIC_SUPABASE_ANON_KEY',
          'DEPLOY_TARGET_ENV',
        ],
      },
    ]);

    for (const entry of plan) {
      const plannedKeys = entry.variables.map((item) => item.key);
      for (const stale of STALE_REMOVED_KEYS) {
        expect(plannedKeys).not.toContain(stale);
      }
    }

    const setEnvVariableFn = jest.fn();
    const deleteEnvSecretFn = jest.fn();
    executeMigrationPlan({
      repo: 'MasarX/masarx-platform',
      plan,
      compiled,
      dryRun: false,
      setEnvVariableFn,
      deleteEnvSecretFn,
    });

    expect(setEnvVariableFn).toHaveBeenCalledTimes(7);
    expect(deleteEnvSecretFn).toHaveBeenCalledTimes(7);
    expect(setEnvVariableFn).toHaveBeenCalledWith(
      'MasarX/masarx-platform',
      'dev',
      'SUPABASE_PROJECT_REF',
      'devrefabcdefghijklmn',
      { dryRun: false },
    );
    expect(setEnvVariableFn).toHaveBeenCalledWith(
      'MasarX/masarx-platform',
      'stg',
      'DEPLOY_TARGET_ENV',
      'stg',
      { dryRun: false },
    );
  });

  test('rejects prod writes and performs zero mutations when prod is requested alone or with dev', async () => {
    const getApiKeysFn = jest.fn(async () => ({ anon: 'synthetic-anon' }));
    const projects = [
      { name: 'fixture-dev', ref: 'devrefabcdefghijklmn' },
      { name: 'fixture-prod', ref: 'prodrefabcdefghijklm' },
    ];

    await expect(
      buildMigrationPlan({
        envs: ['prod'],
        projectPrefix: 'fixture',
        projects,
        token: 'synthetic-token',
        compiled,
        getApiKeysFn,
      }),
    ).rejects.toThrow(/stage "prod" \(environment "prod"\): stage policy allows zero variables/);

    await expect(
      buildMigrationPlan({
        envs: ['dev', 'prod'],
        projectPrefix: 'fixture',
        projects,
        token: 'synthetic-token',
        compiled,
        getApiKeysFn,
      }),
    ).rejects.toThrow(/stage "prod" \(environment "prod"\): stage policy allows zero variables/);

    expect(getApiKeysFn).not.toHaveBeenCalled();

    const setEnvVariableFn = jest.fn();
    const deleteEnvSecretFn = jest.fn();
    expect(() =>
      executeMigrationPlan({
        repo: 'MasarX/masarx-platform',
        plan: [
          {
            stage: 'dev',
            ghEnvName: 'dev',
            variables: [{ key: 'SUPABASE_PROJECT_REF', value: 'devrefabcdefghijklmn' }],
            deleteSecrets: [],
          },
          {
            stage: 'prod',
            ghEnvName: 'prod',
            variables: [{ key: 'SUPABASE_PROJECT_REF', value: 'prodrefabcdefghijklm' }],
            deleteSecrets: [],
          },
        ],
        compiled,
        dryRun: false,
        setEnvVariableFn,
        deleteEnvSecretFn,
      }),
    ).toThrow(/stage "prod" \(environment "prod"\): stage policy allows zero variables/);

    expect(setEnvVariableFn).not.toHaveBeenCalled();
    expect(deleteEnvSecretFn).not.toHaveBeenCalled();
  });

  test('rejects unsupported target stages and disallowed or stale variable keys before any mutation', () => {
    for (const invalidTarget of ['db-dev', 'db-stg', 'staging', 'production', 'qa']) {
      expect(() => resolveStageTarget(invalidTarget, compiled)).toThrow(/Unsupported deploy target stage/);
    }

    const setEnvVariableFn = jest.fn();
    const deleteEnvSecretFn = jest.fn();
    expect(() =>
      executeMigrationPlan({
        repo: 'MasarX/masarx-platform',
        plan: [
          {
            stage: 'dev',
            ghEnvName: 'dev',
            variables: [{ key: 'SUPABASE_PROJECT_ID', value: 'devrefabcdefghijklmn' }],
            deleteSecrets: [],
          },
        ],
        compiled,
        dryRun: false,
        setEnvVariableFn,
        deleteEnvSecretFn,
      }),
    ).toThrow(/Variable "SUPABASE_PROJECT_ID" is not allowed/);

    expect(() =>
      validateMigrationPlan(
        [
          {
            stage: 'dev',
            ghEnvName: 'dev',
            variables: [{ key: 'VERCEL_ORG_ID', value: 'synthetic-org' }],
            deleteSecrets: [],
          },
        ],
        compiled,
      ),
    ).toThrow(/secret-only identifier "VERCEL_ORG_ID"/);

    expect(() =>
      validateMigrationPlan(
        [
          {
            stage: 'dev',
            ghEnvName: 'dev',
            variables: [{ key: 'SUPABASE_PROJECT_REF', value: 'devrefabcdefghijklmn' }],
            deleteSecrets: ['SUPABASE_ACCESS_TOKEN'],
          },
        ],
        compiled,
      ),
    ).toThrow(/Refusing to delete allowed secret "SUPABASE_ACCESS_TOKEN"/);

    expect(setEnvVariableFn).not.toHaveBeenCalled();
    expect(deleteEnvSecretFn).not.toHaveBeenCalled();
  });
});
