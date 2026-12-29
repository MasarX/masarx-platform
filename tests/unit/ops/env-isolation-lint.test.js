const fs = require('fs');
const path = require('path');
const { loadDeploySurfaceRegistry, compileRegistry } = require('../../../scripts/ops/ci/deploy-surface-registry');
const {
  SECRET_ONLY_IDENTIFIER_KEYS,
  normalizeMode,
  validateAllowanceMetadata,
  buildEnvPolicyMap,
  compileExtraKeyPolicy,
  resolveEnvExtraKeyAllowances,
  compileUnmanagedEnvironmentPolicy,
  loadEnvironmentDriftPolicy,
  isUnmanagedEnvironmentAllowed,
  collectEnvironmentCatalogViolations,
  lintKeySet,
  evaluateEnvironmentPolicy,
} = require('../../../scripts/ops/ci/env-isolation-lint');

const FIXED_NOW = '2026-12-17T09:00:00Z';

describe('env-isolation-lint', () => {
  test('normalizeMode maps common inputs and rejects invalid values', () => {
    expect(normalizeMode('')).toBe('warn');
    expect(normalizeMode('warn')).toBe('warn');
    expect(normalizeMode('enforce')).toBe('enforce');
    expect(normalizeMode('off')).toBe('off');
    expect(() => normalizeMode('unknown')).toThrow(/Invalid --mode/);
  });

  test('buildEnvPolicyMap models the live 6-environment inventory with prod reviewers and secret-only identifiers', () => {
    const { registry } = loadDeploySurfaceRegistry({});
    const compiled = compileRegistry(registry);
    const map = buildEnvPolicyMap(compiled);

    expect(Array.from(map.keys()).sort()).toEqual([
      'dev',
      'dev-container-images',
      'fieldops-android-ci-signing',
      'prod',
      'provider-certification',
      'stg',
    ]);

    const dev = map.get('dev');
    expect(dev.kind).toBe('deploy');
    expect(dev.requireReviewers).toBe(false);
    expect(dev.allowedSecretsRaw).toEqual([
      'CLOUDFLARE_ACCOUNT_ID',
      'CLOUDFLARE_API_TOKEN',
      'CLOUDFLARE_CONSOLE_V2_ACCOUNT_ID',
      'CLOUDFLARE_CONSOLE_V2_API_TOKEN',
      'DEV_CONSOLE_HEALTH_BYPASS',
      'DEV_PORTAL_HEALTH_BYPASS',
      'DEV_RECOVERY_BINDING',
      'DEV_SWEEP_DECRYPT_KEY',
      'DEV_SWEEP_JOURNEY_PASSWORDS',
      'MARKETING_IP_HASH_SALT',
      'MARKETING_TURNSTILE_SECRET_KEY',
      'SUPABASE_ACCESS_TOKEN',
      'SUPABASE_DB_PASSWORD',
      'SUPABASE_JWT_SECRET',
      'VERCEL_ORG_ID',
      'VERCEL_PROJECT_ID_CONSOLE',
      'VERCEL_PROJECT_ID_PORTAL',
      'VERCEL_TOKEN',
    ]);
    expect(dev.allowedVarsRaw).toEqual([
      'API_GATEWAY_CORS_ALLOW_ORIGINS',
      'CLOUDFLARE_PAGES_PROJECT_LANDING',
      'CLOUDFLARE_WORKER_CONSOLE_V2',
      'CONSOLE_V2_ALLOWED_ORIGINS',
      'CONSOLE_V2_DEV_ORIGIN',
      'CORS_ALLOW_ORIGIN',
      'DEV_DEPLOY_TARGET',
      'LABEL_RENDERER_CORS_ALLOW_ORIGINS',
      'LANDING_CORS_ALLOW_ORIGINS',
      'LANDING_SITE_URL',
      'LANDING_TURNSTILE_SITE_KEY',
      'NEXT_PUBLIC_SUPABASE_ANON_KEY',
      'NEXT_PUBLIC_SUPABASE_URL',
      'NEXT_PUBLIC_UI_MAP_TILE_ORIGINS',
      'NEXT_PUBLIC_UI_TRUSTED_EXTERNAL_DATA_ORIGINS',
      'PORTAL_ALLOWED_ORIGINS',
      'PORTAL_DEV_ORIGIN',
      'PUBLIC_TRACKING_CORS_ALLOW_ORIGINS',
      'SUPABASE_PROJECT_REF',
    ]);
    expect(dev.allowedVarsRaw).not.toContain('PORTAL_STG_ORIGIN');
    expect(dev.allowedVarsRaw).not.toContain('PORTAL_PROD_ORIGIN');
    for (const secretOnlyKey of SECRET_ONLY_IDENTIFIER_KEYS) {
      expect(dev.allowedVarsRaw).not.toContain(secretOnlyKey);
    }

    const stg = map.get('stg');
    expect(stg.kind).toBe('deploy');
    expect(stg.requireReviewers).toBe(false);
    expect(stg.allowedSecretsRaw).toEqual([
      'CLOUDFLARE_ACCOUNT_ID',
      'CLOUDFLARE_API_TOKEN',
      'CLOUDFLARE_CONSOLE_V2_ACCOUNT_ID',
      'CLOUDFLARE_CONSOLE_V2_API_TOKEN',
      'MARKETING_IP_HASH_SALT',
      'MARKETING_TURNSTILE_SECRET_KEY',
      'STG_BACKUP_PASSPHRASE',
      'STG_BACKUP_POOLER_HOST',
      'STG_CONSOLE_HEALTH_BYPASS',
      'STG_PORTAL_HEALTH_BYPASS',
      'SUPABASE_ACCESS_TOKEN',
      'SUPABASE_DB_PASSWORD',
      'SUPABASE_JWT_SECRET',
      'VERCEL_ORG_ID',
      'VERCEL_PROJECT_ID_CONSOLE',
      'VERCEL_PROJECT_ID_PORTAL',
      'VERCEL_TOKEN',
    ]);
    expect(stg.allowedVarsRaw).toEqual([
      'API_GATEWAY_CORS_ALLOW_ORIGINS',
      'CLOUDFLARE_PAGES_PROJECT_LANDING',
      'CLOUDFLARE_WORKER_CONSOLE_V2',
      'CONSOLE_V2_ALLOWED_ORIGINS',
      'CONSOLE_V2_LEGACY_REDIRECTS',
      'CONSOLE_V2_STG_ORIGIN',
      'CORS_ALLOW_ORIGIN',
      'DB_APPLY_HISTORY_DAYS',
      'DB_REARMED_AT',
      'DEPLOY_TARGET_ENV',
      'LABEL_RENDERER_CORS_ALLOW_ORIGINS',
      'LANDING_CORS_ALLOW_ORIGINS',
      'LANDING_SITE_URL',
      'LANDING_TURNSTILE_SITE_KEY',
      'NEXT_PUBLIC_SUPABASE_ANON_KEY',
      'NEXT_PUBLIC_SUPABASE_URL',
      'NEXT_PUBLIC_UI_MAP_TILE_ORIGINS',
      'NEXT_PUBLIC_UI_TRUSTED_EXTERNAL_DATA_ORIGINS',
      'PORTAL_ALLOWED_ORIGINS',
      'PORTAL_STG_ORIGIN',
      'PUBLIC_TRACKING_CORS_ALLOW_ORIGINS',
      'SUPABASE_PROJECT_REF',
    ]);
    expect(stg.allowedSecretsRaw).not.toContain('DEV_SWEEP_DECRYPT_KEY');
    expect(stg.allowedVarsRaw).not.toContain('CONSOLE_V2_DEV_ORIGIN');
    expect(stg.allowedVarsRaw).not.toContain('PORTAL_DEV_ORIGIN');
    expect(stg.allowedVarsRaw).not.toContain('PORTAL_PROD_ORIGIN');
    for (const secretOnlyKey of SECRET_ONLY_IDENTIFIER_KEYS) {
      expect(stg.allowedVarsRaw).not.toContain(secretOnlyKey);
    }

    const prod = map.get('prod');
    expect(prod.kind).toBe('deploy');
    expect(prod.requireReviewers).toBe(true);
    expect(prod.allowedSecretsRaw).toEqual([]);
    expect(prod.allowedVarsRaw).toEqual([
      'CONSOLE_V2_ALLOWED_ORIGINS',
      'CONSOLE_V2_PROD_ORIGIN',
      'PORTAL_ALLOWED_ORIGINS',
      'PORTAL_PROD_ORIGIN',
    ]);

    const devImages = map.get('dev-container-images');
    expect(devImages.kind).toBe('utility');
    expect(devImages.requireReviewers).toBe(false);
    expect(devImages.workflowConsumers).toEqual(['.github/workflows/main.yml']);
    expect(devImages.allowedSecretsRaw).toEqual([
      'DEV_RUNTIME_BROWSER_PROFILE',
      'DEV_RUNTIME_TURNSTILE_SITE_KEY',
    ]);
    expect(devImages.allowedVarsRaw).toEqual([]);

    const androidSigning = map.get('fieldops-android-ci-signing');
    expect(androidSigning.kind).toBe('utility');
    expect(androidSigning.requireReviewers).toBe(false);
    expect(androidSigning.workflowConsumers).toEqual(['.github/workflows/main.yml']);
    expect(androidSigning.allowedSecretsRaw).toEqual([
      'FIELDOPS_CI_KEYSTORE_B64',
      'FIELDOPS_CI_KEYSTORE_PASSWORD',
    ]);
    expect(androidSigning.allowedVarsRaw).toEqual([]);

    const providerCert = map.get('provider-certification');
    expect(providerCert.kind).toBe('utility');
    expect(providerCert.requireReviewers).toBe(false);
    expect(providerCert.workflowConsumers).toEqual(['.github/workflows/scheduled-security-health.yml']);
    expect(providerCert.allowedSecretsRaw).toEqual([]);
    expect(providerCert.allowedVarsRaw).toEqual([]);
  });

  test('only the DEV database stage adds the recovery binding and it is never a variable', () => {
    const compiled = compileRegistry(loadDeploySurfaceRegistry().registry);
    const key = 'DEV_RECOVERY_BINDING';
    const db = compiled.surfaces.find(surface => surface.surface_id === 'db');
    expect(db.allowedSecretsByStage.dev.raw).toEqual([...db.allowedSecrets.raw, key]);
    for (const surface of compiled.surfaces) {
      expect(lintKeySet([key], surface.allowedSecrets)).toEqual([key]);
      for (const [stage, secrets] of Object.entries(surface.allowedSecretsByStage)) {
        expect(lintKeySet([key], secrets)).toEqual(surface === db && stage === 'dev' ? [] : [key]);
      }
    }
    for (const [name, policy] of buildEnvPolicyMap(compiled)) {
      expect(lintKeySet([key], policy.allowedSecretsCompiled)).toEqual(name === 'dev' ? [] : [key]);
      expect(lintKeySet([key], policy.allowedVarsCompiled)).toEqual([key]);
    }
  });

  test('current repo environment-drift-policy.json has zero temporary allowances and validates cleanly', () => {
    const policy = loadEnvironmentDriftPolicy({ now: FIXED_NOW });
    expect(policy.allowLegacyAliasEntries).toEqual([]);
    expect(policy.allowLegacyAliasNames).toEqual([]);
    expect(policy.compiledExtraKeyPolicy.byEnv.size).toBe(0);
    expect(policy.compiledExtraKeyPolicy.byEnvPattern).toEqual([]);
  });

  test('undeclared secret or variable keys and reviewer mismatches fail drift evaluation', () => {
    const { registry } = loadDeploySurfaceRegistry({});
    const compiled = compileRegistry(registry);
    const map = buildEnvPolicyMap(compiled);

    const dev = map.get('dev');
    expect(lintKeySet(['SUPABASE_ACCESS_TOKEN', 'UNDECLARED_SECRET'], dev.allowedSecretsCompiled)).toEqual([
      'UNDECLARED_SECRET',
    ]);
    expect(lintKeySet(['SUPABASE_PROJECT_REF', 'VERCEL_ORG_ID'], dev.allowedVarsCompiled)).toEqual([
      'VERCEL_ORG_ID',
    ]);

    const devViolation = evaluateEnvironmentPolicy({
      policy: dev,
      secrets: ['SUPABASE_ACCESS_TOKEN', 'UNDECLARED_SECRET'],
      vars: ['SUPABASE_PROJECT_REF', 'VERCEL_ORG_ID', 'VERCEL_PROJECT_ID_CONSOLE', 'VERCEL_PROJECT_ID_PORTAL'],
      requiredReviewerCount: 0,
    });
    expect(devViolation).toMatchObject({
      env: 'dev',
      extra_secrets: ['UNDECLARED_SECRET'],
      extra_vars: ['VERCEL_ORG_ID', 'VERCEL_PROJECT_ID_CONSOLE', 'VERCEL_PROJECT_ID_PORTAL'],
    });

    const prod = map.get('prod');
    expect(evaluateEnvironmentPolicy({
      policy: prod,
      secrets: [],
      vars: [],
      requiredReviewerCount: 1,
    })).toBeNull();
    expect(evaluateEnvironmentPolicy({
      policy: prod,
      secrets: [],
      vars: [],
      requiredReviewerCount: 0,
    })).toMatchObject({
      env: 'prod',
      reviewers_expected: '>=1',
      reviewers_actual: 0,
    });
  });

  test('buildEnvPolicyMap rejects secret-only identifiers in allowed_var_keys and extra key allowances', () => {
    const { registry } = loadDeploySurfaceRegistry({});
    const compiled = compileRegistry(registry);

    for (const secretOnlyKey of ['VERCEL_ORG_ID', 'VERCEL_PROJECT_ID_CONSOLE', 'VERCEL_PROJECT_ID_PORTAL']) {
      const extraKeyPolicy = compileExtraKeyPolicy({
        allow_extra_keys_by_environment: {
          dev: {
            owner: 'MasarX Delivery',
            expires_on: '2026-12-31',
            vars: [secretOnlyKey],
            secrets: [],
          },
        },
      }, { now: FIXED_NOW });

      expect(() => buildEnvPolicyMap(compiled, { extraKeyPolicy })).toThrow(
        new RegExp(`Secret-only identifier "${secretOnlyKey}" cannot be allowed as a variable`),
      );
    }

    const mutated = JSON.parse(JSON.stringify(registry));
    const consoleSurface = mutated.surfaces.find((s) => s.surface_id === 'console');
    consoleSurface.allowed_var_keys_by_stage.dev.push('VERCEL_ORG_ID');
    const compiledMutated = compileRegistry(mutated);
    expect(() => buildEnvPolicyMap(compiledMutated)).toThrow(/Secret-only identifier "VERCEL_ORG_ID"/);
  });

  test('collectEnvironmentCatalogViolations rejects legacy alias envs without an owned non-expired allowance', () => {
    const strictPolicy = compileUnmanagedEnvironmentPolicy({
      allow_unmanaged_environment_names: ['Preview'],
      allow_unmanaged_environment_name_patterns: ['^tmp-qa-'],
      allow_legacy_environment_alias_names: [],
    }, { now: FIXED_NOW });

    expect(isUnmanagedEnvironmentAllowed('Preview', strictPolicy)).toBe(true);
    expect(isUnmanagedEnvironmentAllowed('tmp-qa-123', strictPolicy)).toBe(true);
    expect(isUnmanagedEnvironmentAllowed('github-pages', strictPolicy)).toBe(false);

    expect(collectEnvironmentCatalogViolations({
      expectedEnvs: ['dev', 'stg'],
      actualEnvs: ['dev', 'db-staging', 'Preview', 'tmp-qa-123', 'github-pages'],
      unmanagedPolicy: strictPolicy,
      includeUnmanaged: true,
    })).toEqual([
      { env: 'stg', kind: 'missing_environment' },
      { env: 'db-staging', kind: 'legacy_environment_alias' },
      { env: 'github-pages', kind: 'unexpected_unmanaged_environment' },
    ]);

    const ownedPolicy = compileUnmanagedEnvironmentPolicy({
      allow_unmanaged_environment_names: ['Preview'],
      allow_unmanaged_environment_name_patterns: [],
      allow_legacy_environment_alias_names: [
        { env_name: 'db-staging', owner: 'MasarX Delivery', expires_on: '2026-12-17' },
      ],
    }, { now: FIXED_NOW });

    expect(collectEnvironmentCatalogViolations({
      expectedEnvs: ['dev'],
      actualEnvs: ['dev', 'db-staging', 'Preview'],
      unmanagedPolicy: ownedPolicy,
      includeUnmanaged: true,
    })).toEqual([]);
  });

  test('rejects bare strings, missing owner, malformed expires_on, and expired allowances fail-closed', () => {
    // Bare string legacy alias
    expect(() => compileUnmanagedEnvironmentPolicy({
      allow_legacy_environment_alias_names: ['db-staging'],
    }, { now: FIXED_NOW })).toThrow(/Invalid drift allowance/);

    // Missing owner / missing expires_on / malformed / invalid calendar date / expired
    const invalidMetadataCases = [
      { owner: '', expires_on: '2026-12-31' },
      { expires_on: '2026-12-31' },
      { owner: 'MasarX Delivery' },
      { owner: 'MasarX Delivery', expires_on: '2026-12-31T00:00:00Z' },
      { owner: 'MasarX Delivery', expires_on: '2026-02-30' },
      { owner: 'MasarX Delivery', expires_on: '2026-12-16' },
    ];

    for (const meta of invalidMetadataCases) {
      expect(() => validateAllowanceMetadata(meta, { context: 'test', now: FIXED_NOW })).toThrow();
      expect(() => compileUnmanagedEnvironmentPolicy({
        allow_legacy_environment_alias_names: [{ env_name: 'db-staging', ...meta }],
      }, { now: FIXED_NOW })).toThrow();
      expect(() => compileExtraKeyPolicy({
        allow_extra_keys_by_environment: {
          dev: { ...meta, secrets: ['TEMP_KEY'], vars: [] },
        },
      }, { now: FIXED_NOW })).toThrow();
      expect(() => compileExtraKeyPolicy({
        allow_extra_keys_by_environment_patterns: [
          { env_name_pattern: '^dev$', ...meta, secrets: ['TEMP_KEY'], vars: [] },
        ],
      }, { now: FIXED_NOW })).toThrow();
    }
  });

  test('compileExtraKeyPolicy resolves owned non-expired env and pattern allowances and merges into env policy', () => {
    const policy = compileExtraKeyPolicy({
      allow_extra_keys_by_environment: {
        dev: {
          owner: 'MasarX Delivery',
          expires_on: '2026-12-20',
          secrets: ['TEMP_DEV_SECRET'],
          vars: [],
        },
      },
      allow_extra_keys_by_environment_patterns: [
        {
          env_name_pattern: '^(dev|stg)$',
          owner: 'MasarX Delivery',
          expires_on: '2026-12-17',
          vars: ['EXAMPLE_EXTRA_VARIABLE'],
          secrets: [],
        },
      ],
    }, { now: FIXED_NOW });

    const devAllowances = resolveEnvExtraKeyAllowances('dev', policy);
    expect(devAllowances.secretsRaw).toEqual(['TEMP_DEV_SECRET']);
    expect(devAllowances.varsRaw).toEqual(['EXAMPLE_EXTRA_VARIABLE']);

    const stgAllowances = resolveEnvExtraKeyAllowances('stg', policy);
    expect(stgAllowances.secretsRaw).toEqual([]);
    expect(stgAllowances.varsRaw).toEqual(['EXAMPLE_EXTRA_VARIABLE']);

    const { registry } = loadDeploySurfaceRegistry({});
    const compiled = compileRegistry(registry);
    const map = buildEnvPolicyMap(compiled, { extraKeyPolicy: policy });
    expect(map.get('dev').allowedSecretsRaw).toContain('TEMP_DEV_SECRET');
    expect(map.get('dev').allowedVarsRaw).toContain('EXAMPLE_EXTRA_VARIABLE');
    expect(map.get('stg').allowedVarsRaw).toContain('EXAMPLE_EXTRA_VARIABLE');
  });

  test('stg allowlist satisfies the workflow contract for every staging job', () => {
    const repoRoot = path.resolve(__dirname, '..', '..', '..');
    const { jobs } = require('yaml').parse(fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'main.yml'), 'utf8'));
    // Shared deploy steps also read optional DEV settings. Check what staging adds: job settings and its own steps.
    const environmentOf = job => job.environment?.name ?? job.environment;
    const devSteps = new Set(Object.values(jobs).filter(job => environmentOf(job) === 'dev')
      .flatMap(job => job.steps.map(step => JSON.stringify(step))));
    const stagingJobs = JSON.stringify(Object.values(jobs).filter(job => environmentOf(job) === 'stg')
      .map(({ env, steps }) => ({ env, steps: steps.filter(step => !devSteps.has(JSON.stringify(step))) })));
    const extractKeys = (text, kind) => Array.from(
      new Set(Array.from(text.matchAll(new RegExp(`\\b${kind}\\.([A-Z0-9_]+)`, 'g')), (m) => m[1])),
    ).sort();

    const { registry } = loadDeploySurfaceRegistry({});
    const stgPolicy = buildEnvPolicyMap(compileRegistry(registry)).get('stg');

    const requiredStgSecrets = Array.from(new Set([
      ...extractKeys(stagingJobs, 'secrets'),
    ])).sort();
    const requiredStgVars = Array.from(new Set([
      ...extractKeys(stagingJobs, 'vars'),
    ])).sort();

    expect(requiredStgSecrets).toEqual(expect.arrayContaining([
      'CLOUDFLARE_CONSOLE_V2_ACCOUNT_ID',
      'CLOUDFLARE_CONSOLE_V2_API_TOKEN',
      'STG_BACKUP_PASSPHRASE',
      'STG_BACKUP_POOLER_HOST',
      'STG_CONSOLE_HEALTH_BYPASS',
      'STG_PORTAL_HEALTH_BYPASS',
      'SUPABASE_ACCESS_TOKEN',
      'SUPABASE_DB_PASSWORD',
    ]));
    expect(requiredStgVars).toEqual(expect.arrayContaining([
      'CLOUDFLARE_WORKER_CONSOLE_V2',
      'CONSOLE_V2_STG_ORIGIN',
      'CORS_ALLOW_ORIGIN',
      'DB_APPLY_HISTORY_DAYS',
      'DB_REARMED_AT',
      'DEPLOY_TARGET_ENV',
      'NEXT_PUBLIC_SUPABASE_ANON_KEY',
      'NEXT_PUBLIC_SUPABASE_URL',
      'SUPABASE_PROJECT_REF',
    ]));

    for (const secretName of requiredStgSecrets) {
      expect(stgPolicy.allowedSecretsRaw).toContain(secretName);
      expect(stgPolicy.allowedVarsRaw).not.toContain(secretName);
    }
    for (const varName of requiredStgVars) {
      expect(stgPolicy.allowedVarsRaw).toContain(varName);
      expect(stgPolicy.allowedSecretsRaw).not.toContain(varName);
    }

    expect(evaluateEnvironmentPolicy({
      policy: stgPolicy,
      secrets: requiredStgSecrets,
      vars: requiredStgVars,
      requiredReviewerCount: 0,
    })).toBeNull();
  });

  test('rejects mixed exact and pattern secret/variable overlaps in policy and actual evaluation', () => {
    const { registry } = loadDeploySurfaceRegistry({});
    const compiled = compileRegistry(registry);

    // 1. Variable pattern matching an exact secret
    const varPatternMatchingExactSecret = compileExtraKeyPolicy({
      allow_extra_keys_by_environment: {
        dev: {
          owner: 'MasarX Delivery',
          expires_on: '2026-12-31',
          vars: ['re:^SUPABASE_ACCESS_.*$'],
          secrets: [],
        },
      },
    }, { now: FIXED_NOW });
    expect(() => buildEnvPolicyMap(compiled, { extraKeyPolicy: varPatternMatchingExactSecret })).toThrow(
      /Key "SUPABASE_ACCESS_TOKEN" cannot be allowed as both a secret and a variable/,
    );

    // 2. Secret pattern matching an exact variable
    const secretPatternMatchingExactVar = compileExtraKeyPolicy({
      allow_extra_keys_by_environment: {
        dev: {
          owner: 'MasarX Delivery',
          expires_on: '2026-12-31',
          vars: [],
          secrets: ['re:^SUPABASE_PROJECT_.*$'],
        },
      },
    }, { now: FIXED_NOW });
    expect(() => buildEnvPolicyMap(compiled, { extraKeyPolicy: secretPatternMatchingExactVar })).toThrow(
      /Key "SUPABASE_PROJECT_REF" cannot be allowed as both a secret and a variable/,
    );

    // 3. Identical regex pattern in both secret and variable allowlists
    const identicalPatternOverlap = compileExtraKeyPolicy({
      allow_extra_keys_by_environment: {
        dev: {
          owner: 'MasarX Delivery',
          expires_on: '2026-12-31',
          vars: ['re:^CUSTOM_SHARED_.*$'],
          secrets: ['re:^CUSTOM_SHARED_.*$'],
        },
      },
    }, { now: FIXED_NOW });
    expect(() => buildEnvPolicyMap(compiled, { extraKeyPolicy: identicalPatternOverlap })).toThrow(
      /Pattern "re:\^CUSTOM_SHARED_\.\*\$" cannot be allowed as both a secret and a variable/,
    );

    // 4. Distinct secret and variable regex patterns overlapping on an actual variable name
    const overlappingRegexPolicy = compileExtraKeyPolicy({
      allow_extra_keys_by_environment: {
        dev: {
          owner: 'MasarX Delivery',
          expires_on: '2026-12-31',
          vars: ['re:^CUSTOM_APP_.*$'],
          secrets: ['re:^CUSTOM_APP_.*_TOKEN$'],
        },
      },
    }, { now: FIXED_NOW });
    const devWithPatterns = buildEnvPolicyMap(compiled, { extraKeyPolicy: overlappingRegexPolicy }).get('dev');
    const violation = evaluateEnvironmentPolicy({
      policy: devWithPatterns,
      secrets: ['CUSTOM_APP_API_TOKEN'],
      vars: ['CUSTOM_APP_MODE', 'CUSTOM_APP_API_TOKEN'],
      requiredReviewerCount: 0,
    });
    expect(violation).toMatchObject({
      env: 'dev',
      extra_secrets: [],
      extra_vars: ['CUSTOM_APP_API_TOKEN'],
      secret_matching_vars: ['CUSTOM_APP_API_TOKEN'],
    });
  });
});
