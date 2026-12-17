const {
  parseArgs,
  loadCompiledRegistry,
  resolveStageTarget,
  assertValidLegacyAnonJwt,
  selectLegacyAnonJwt,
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

function buildSyntheticJwt({
  role = 'anon',
  ref = 'a'.repeat(20),
  header = { alg: 'HS256', typ: 'JWT' },
  signatureSeed = 'fixture-sig',
} = {}) {
  const encodedHeader = Buffer.from(JSON.stringify(header), 'utf8').toString('base64url');
  const encodedPayload = Buffer.from(
    JSON.stringify({ iss: 'supabase', ref, role, iat: 1700000000, exp: 2000000000 }),
    'utf8',
  ).toString('base64url');
  const encodedSignature = Buffer.from(`${signatureSeed}-${ref}-${role}`, 'utf8').toString('base64url');
  return `${encodedHeader}.${encodedPayload}.${encodedSignature}`;
}

function buildSyntheticPublishableKey(ref) {
  return ['sb', 'publishable', 'fixture', ref].join('_');
}

describe('migrate-deploy-env-vars', () => {
  const compiled = loadCompiledRegistry();
  const DEV_REF = 'a'.repeat(20);
  const STG_REF = 'b'.repeat(20);
  const PROD_REF = 'c'.repeat(20);
  const OTHER_REF = 'd'.repeat(20);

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

  test('selects legacyAnon JWT over publishable anon and builds validated writes for dev and stg without stale keys', async () => {
    const devLegacyJwt = buildSyntheticJwt({ role: 'anon', ref: DEV_REF });
    const stgLegacyJwt = buildSyntheticJwt({ role: 'anon', ref: STG_REF });
    const devPublishable = buildSyntheticPublishableKey(DEV_REF);
    const stgPublishable = buildSyntheticPublishableKey(STG_REF);

    const getApiKeysFn = jest.fn(async (ref) => {
      if (ref === DEV_REF) {
        return {
          anon: devPublishable,
          publishable: devPublishable,
          legacyAnon: devLegacyJwt,
        };
      }
      return {
        anon: stgPublishable,
        publishable: stgPublishable,
        legacyAnon: stgLegacyJwt,
      };
    });
    const projects = [
      { name: 'fixture-dev', ref: DEV_REF },
      { name: 'fixture-stg', ref: STG_REF },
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

    expect(getApiKeysFn).toHaveBeenCalledTimes(2);
    expect(getApiKeysFn).toHaveBeenNthCalledWith(1, DEV_REF, 'synthetic-token', { preferModern: false });
    expect(getApiKeysFn).toHaveBeenNthCalledWith(2, STG_REF, 'synthetic-token', { preferModern: false });

    expect(plan).toEqual([
      {
        stage: 'dev',
        ghEnvName: 'dev',
        variables: [
          { key: 'SUPABASE_PROJECT_REF', value: DEV_REF },
          { key: 'NEXT_PUBLIC_SUPABASE_URL', value: `https://${DEV_REF}.supabase.co` },
          { key: 'NEXT_PUBLIC_SUPABASE_ANON_KEY', value: devLegacyJwt },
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
          { key: 'SUPABASE_PROJECT_REF', value: STG_REF },
          { key: 'NEXT_PUBLIC_SUPABASE_URL', value: `https://${STG_REF}.supabase.co` },
          { key: 'NEXT_PUBLIC_SUPABASE_ANON_KEY', value: stgLegacyJwt },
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
      const anonEntry = entry.variables.find((item) => item.key === 'NEXT_PUBLIC_SUPABASE_ANON_KEY');
      expect(anonEntry.value).not.toBe(devPublishable);
      expect(anonEntry.value).not.toBe(stgPublishable);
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
      'NEXT_PUBLIC_SUPABASE_ANON_KEY',
      devLegacyJwt,
      { dryRun: false },
    );
    expect(setEnvVariableFn).toHaveBeenCalledWith(
      'MasarX/masarx-platform',
      'stg',
      'NEXT_PUBLIC_SUPABASE_ANON_KEY',
      stgLegacyJwt,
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

  test('retries with reveal=true when initial response masks legacyAnon while returning publishable key', async () => {
    const devLegacyJwt = buildSyntheticJwt({ role: 'anon', ref: DEV_REF });
    const devPublishable = buildSyntheticPublishableKey(DEV_REF);
    const getApiKeysFn = jest.fn(async (_ref, _token, opts) => {
      if (opts?.reveal === true) {
        return { anon: devLegacyJwt, publishable: devPublishable, legacyAnon: devLegacyJwt };
      }
      return { anon: devPublishable, publishable: devPublishable, legacyAnon: null };
    });

    const plan = await buildMigrationPlan({
      envs: ['dev'],
      projectPrefix: 'fixture',
      projects: [{ name: 'fixture-dev', ref: DEV_REF }],
      token: 'synthetic-token',
      compiled,
      getApiKeysFn,
    });

    expect(getApiKeysFn).toHaveBeenCalledTimes(2);
    expect(getApiKeysFn).toHaveBeenNthCalledWith(1, DEV_REF, 'synthetic-token', { preferModern: false });
    expect(getApiKeysFn).toHaveBeenNthCalledWith(2, DEV_REF, 'synthetic-token', {
      preferModern: false,
      reveal: true,
    });
    expect(plan[0].variables.find((v) => v.key === 'NEXT_PUBLIC_SUPABASE_ANON_KEY').value).toBe(devLegacyJwt);
  });

  test('rejects publishable-only or missing legacyAnon before any write', async () => {
    const devPublishable = buildSyntheticPublishableKey(DEV_REF);
    const getApiKeysFn = jest.fn(async () => ({
      anon: devPublishable,
      publishable: devPublishable,
      legacyAnon: null,
    }));

    await expect(
      buildMigrationPlan({
        envs: ['dev'],
        projectPrefix: 'fixture',
        projects: [{ name: 'fixture-dev', ref: DEV_REF }],
        token: 'synthetic-token',
        compiled,
        getApiKeysFn,
      }),
    ).rejects.toThrow(/no legacyAnon key/i);

    expect(() =>
      selectLegacyAnonJwt(
        { anon: devPublishable, publishable: devPublishable },
        { stage: 'dev', ghEnvName: 'dev', projectRef: DEV_REF },
      ),
    ).toThrow(/no legacyAnon key/i);

    expect(() => assertValidLegacyAnonJwt(devPublishable, DEV_REF, 'dev')).toThrow(
      /expected a 3-segment legacy anon JWT/i,
    );
  });

  test('rejects wrong JWT role, mismatched project ref, or malformed JWT before any write', async () => {
    const wrongRoleJwt = buildSyntheticJwt({ role: 'service_role', ref: DEV_REF });
    const wrongRefJwt = buildSyntheticJwt({ role: 'anon', ref: OTHER_REF });
    const nonJsonPayloadJwt = [
      Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' }), 'utf8').toString('base64url'),
      Buffer.from('not-json', 'utf8').toString('base64url'),
      Buffer.from('fixture-sig', 'utf8').toString('base64url'),
    ].join('.');

    const projects = [{ name: 'fixture-dev', ref: DEV_REF }];

    await expect(
      buildMigrationPlan({
        envs: ['dev'],
        projectPrefix: 'fixture',
        projects,
        token: 'synthetic-token',
        compiled,
        getApiKeysFn: jest.fn(async () => ({ legacyAnon: wrongRoleJwt, anon: wrongRoleJwt })),
      }),
    ).rejects.toThrow(/expected JWT payload role="anon", got "service_role"/);

    await expect(
      buildMigrationPlan({
        envs: ['dev'],
        projectPrefix: 'fixture',
        projects,
        token: 'synthetic-token',
        compiled,
        getApiKeysFn: jest.fn(async () => ({ legacyAnon: wrongRefJwt, anon: wrongRefJwt })),
      }),
    ).rejects.toThrow(new RegExp(`JWT payload ref="${OTHER_REF}" does not match target project ref "${DEV_REF}"`));

    await expect(
      buildMigrationPlan({
        envs: ['dev'],
        projectPrefix: 'fixture',
        projects,
        token: 'synthetic-token',
        compiled,
        getApiKeysFn: jest.fn(async () => ({ legacyAnon: nonJsonPayloadJwt, anon: nonJsonPayloadJwt })),
      }),
    ).rejects.toThrow(/unable to decode base64url JWT header\/payload JSON/);
  });

  test('performs zero mutations on stage 1 if stage 2 fails JWT validation', async () => {
    const devLegacyJwt = buildSyntheticJwt({ role: 'anon', ref: DEV_REF });
    const stgPublishable = buildSyntheticPublishableKey(STG_REF);
    const stgWrongRefJwt = buildSyntheticJwt({ role: 'anon', ref: DEV_REF });
    const stgWrongRoleJwt = buildSyntheticJwt({ role: 'service_role', ref: STG_REF });

    const projects = [
      { name: 'fixture-dev', ref: DEV_REF },
      { name: 'fixture-stg', ref: STG_REF },
    ];

    const failureCases = [
      {
        label: 'publishable-only stage 2',
        stgKeys: { anon: stgPublishable, publishable: stgPublishable, legacyAnon: null },
        planAnonValue: stgPublishable,
        buildError: /no legacyAnon key/i,
        execError: /expected a 3-segment legacy anon JWT/i,
      },
      {
        label: 'mismatched ref on stage 2',
        stgKeys: { anon: stgWrongRefJwt, legacyAnon: stgWrongRefJwt },
        planAnonValue: stgWrongRefJwt,
        buildError: new RegExp(`does not match target project ref "${STG_REF}"`),
        execError: new RegExp(`does not match target project ref "${STG_REF}"`),
      },
      {
        label: 'wrong role on stage 2',
        stgKeys: { anon: stgWrongRoleJwt, legacyAnon: stgWrongRoleJwt },
        planAnonValue: stgWrongRoleJwt,
        buildError: /expected JWT payload role="anon", got "service_role"/,
        execError: /expected JWT payload role="anon", got "service_role"/,
      },
    ];

    for (const testCase of failureCases) {
      const setEnvVariableFn = jest.fn();
      const deleteEnvSecretFn = jest.fn();
      const getApiKeysFn = jest.fn(async (ref) => (
        ref === DEV_REF
          ? { anon: devLegacyJwt, legacyAnon: devLegacyJwt }
          : testCase.stgKeys
      ));

      await expect(
        buildMigrationPlan({
          envs: ['dev', 'stg'],
          projectPrefix: 'fixture',
          projects,
          token: 'synthetic-token',
          compiled,
          deleteSecrets: true,
          getApiKeysFn,
        }),
      ).rejects.toThrow(testCase.buildError);

      expect(() =>
        executeMigrationPlan({
          repo: 'MasarX/masarx-platform',
          plan: [
            {
              stage: 'dev',
              ghEnvName: 'dev',
              variables: [
                { key: 'SUPABASE_PROJECT_REF', value: DEV_REF },
                { key: 'NEXT_PUBLIC_SUPABASE_URL', value: `https://${DEV_REF}.supabase.co` },
                { key: 'NEXT_PUBLIC_SUPABASE_ANON_KEY', value: devLegacyJwt },
              ],
              deleteSecrets: ['SUPABASE_PROJECT_REF', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY'],
            },
            {
              stage: 'stg',
              ghEnvName: 'stg',
              variables: [
                { key: 'SUPABASE_PROJECT_REF', value: STG_REF },
                { key: 'NEXT_PUBLIC_SUPABASE_URL', value: `https://${STG_REF}.supabase.co` },
                { key: 'NEXT_PUBLIC_SUPABASE_ANON_KEY', value: testCase.planAnonValue },
                { key: 'DEPLOY_TARGET_ENV', value: 'stg' },
              ],
              deleteSecrets: [
                'SUPABASE_PROJECT_REF',
                'NEXT_PUBLIC_SUPABASE_URL',
                'NEXT_PUBLIC_SUPABASE_ANON_KEY',
                'DEPLOY_TARGET_ENV',
              ],
            },
          ],
          compiled,
          dryRun: false,
          setEnvVariableFn,
          deleteEnvSecretFn,
        }),
      ).toThrow(testCase.execError);

      expect(setEnvVariableFn).not.toHaveBeenCalled();
      expect(deleteEnvSecretFn).not.toHaveBeenCalled();
    }
  });

  test('rejects prod writes and performs zero mutations when prod is requested alone or with dev', async () => {
    const getApiKeysFn = jest.fn(async (ref) => ({
      anon: buildSyntheticJwt({ role: 'anon', ref }),
      legacyAnon: buildSyntheticJwt({ role: 'anon', ref }),
    }));
    const projects = [
      { name: 'fixture-dev', ref: DEV_REF },
      { name: 'fixture-prod', ref: PROD_REF },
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
            variables: [{ key: 'SUPABASE_PROJECT_REF', value: DEV_REF }],
            deleteSecrets: [],
          },
          {
            stage: 'prod',
            ghEnvName: 'prod',
            variables: [{ key: 'SUPABASE_PROJECT_REF', value: PROD_REF }],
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
            variables: [{ key: 'SUPABASE_PROJECT_ID', value: DEV_REF }],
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
            variables: [{ key: 'SUPABASE_PROJECT_REF', value: DEV_REF }],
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
