const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');
const ts = require('typescript');

const repoRoot = path.resolve(__dirname, '..', '..', '..');
const studioSourcePath = path.join(repoRoot, 'supabase', 'functions', 'integration-plugin-studio', 'index.ts');
const tenantSignupSourcePath = path.join(repoRoot, 'supabase', 'functions', '_shared', 'tenant_signup.ts');
const sharedModulePath = path.join(repoRoot, 'supabase', 'functions', '_shared', 'mod.mjs');
const corsModulePath = path.join(repoRoot, 'supabase', 'functions', '_shared', 'cors.mjs');

const CORRELATION_ID = '550e8400-e29b-41d4-a716-446655440627';
const TENANT_ID = '00000000-0000-4000-8000-000000000001';
const REPORT_ID = '00000000-0000-4000-8000-000000000627';

// PostgrestFilterBuilder implements PromiseLike (.then only, no .catch).
const postgrestLike = (fn) => ({
  then(resolve, reject) {
    return Promise.resolve().then(fn).then(resolve, reject);
  },
});

function findSwallowedDiagnosticWorkarounds(filePath, sourceText) {
  const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
  const violations = [];
  const diagnosticCallPattern = /\b(?:persistOperationReport|ui_create_mapping_operation_report_v1|tenant_signup_request_record_error_v1)\b/;

  function visit(node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'catch') {
      const receiverText = node.expression.expression.getText(sourceFile);
      const handlerText = node.arguments[0]?.getText(sourceFile) ?? '';
      if (diagnosticCallPattern.test(receiverText) && /=>\s*null\b/.test(handlerText)) {
        const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
        violations.push({ line, kind: 'swallowed_catch_null' });
      }
    }

    if (ts.isTryStatement(node) && node.catchClause) {
      const tryText = node.tryBlock.getText(sourceFile);
      const catchStatements = node.catchClause.block.statements;
      if (diagnosticCallPattern.test(tryText) && catchStatements.length === 0) {
        const line = sourceFile.getLineAndCharacterOfPosition(node.catchClause.getStart(sourceFile)).line + 1;
        violations.push({ line, kind: 'empty_catch_block' });
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return violations;
}

describe('shared Edge failure diagnostic helper', () => {
  let shared;

  beforeAll(async () => {
    shared = await import(pathToFileURL(sharedModulePath).href);
  });

  test('returns persisted: true and data without logging when write succeeds', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const withRow = await shared.recordFailureDiagnostic({
        service: 'integration-plugin-studio',
        correlationId: CORRELATION_ID,
        recordKind: 'plugin_studio_operation_report',
        write: () => postgrestLike(() => ({ data: { id: REPORT_ID }, error: null })),
      });
      expect(withRow).toEqual({
        persisted: true,
        data: { id: REPORT_ID },
        db_error_code: null,
      });

      const withOkTrue = await shared.recordFailureDiagnostic({
        service: 'tenant-signup',
        correlationId: CORRELATION_ID,
        recordKind: 'tenant_signup_review_failure',
        write: () => postgrestLike(() => ({ data: { ok: true, id: REPORT_ID }, error: null })),
      });
      expect(withOkTrue).toEqual({
        persisted: true,
        data: { ok: true, id: REPORT_ID },
        db_error_code: null,
      });

      const withNull = await shared.recordFailureDiagnostic({
        service: 'tenant-signup',
        correlationId: CORRELATION_ID,
        recordKind: 'tenant_signup_review_failure',
        write: () => postgrestLike(() => ({ data: null, error: null })),
      });
      expect(withNull).toEqual({
        persisted: true,
        data: null,
        db_error_code: null,
      });

      expect(warnSpy).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  test.each([
    {
      label: 'allowlisted RPC error code',
      write: () => postgrestLike(() => ({
        data: null,
        error: { code: '23505', message: 'secret detail should never be logged' },
      })),
      level: 'warn',
      expectedDbCode: '23505',
      consoleMethod: 'warn',
    },
    {
      label: 'unrecognized RPC error code',
      write: () => postgrestLike(() => ({
        data: null,
        error: { code: 'SECRET_CUSTOM_CODE', message: 'secret detail should never be logged' },
      })),
      level: 'warn',
      expectedDbCode: 'unclassified',
      consoleMethod: 'warn',
    },
    {
      label: 'structured { ok: false } request_not_pending envelope',
      write: () => postgrestLike(() => ({
        data: { ok: false, error: { code: 'request_not_pending', message: 'secret detail should never be logged' } },
        error: null,
      })),
      level: 'warn',
      expectedDbCode: 'request_not_pending',
      consoleMethod: 'warn',
    },
    {
      label: 'structured { ok: false } service_role_required envelope',
      write: () => postgrestLike(() => ({
        data: { ok: false, error: { code: 'service_role_required', message: 'secret detail should never be logged' } },
        error: null,
      })),
      level: 'warn',
      expectedDbCode: 'service_role_required',
      consoleMethod: 'warn',
    },
    {
      label: 'array-wrapped single-row { ok: false } envelope',
      write: () => postgrestLike(() => ({
        data: [{ ok: false, error: { code: 'request_not_pending', message: 'secret detail should never be logged' } }],
        error: null,
      })),
      level: 'warn',
      expectedDbCode: 'request_not_pending',
      consoleMethod: 'warn',
    },
    {
      label: 'unwrapped { ok: false } envelope',
      write: () => postgrestLike(() => ({
        ok: false,
        error: { code: 'service_role_required', message: 'secret detail should never be logged' },
      })),
      level: 'warn',
      expectedDbCode: 'service_role_required',
      consoleMethod: 'warn',
    },
    {
      label: 'structured { ok: false } envelope with unsafe free-form error code and PII',
      write: () => postgrestLike(() => ({
        data: {
          ok: false,
          error: {
            code: 'unsafe free-form code pii@example.com',
            message: 'secret detail should never be logged',
          },
        },
        error: null,
      })),
      level: 'warn',
      expectedDbCode: 'unclassified',
      consoleMethod: 'warn',
    },
    {
      label: 'structured { ok: false } envelope with unallowlisted custom code',
      write: () => postgrestLike(() => ({
        data: {
          ok: false,
          error: {
            code: 'SECRET_CUSTOM_CODE',
            message: 'secret detail should never be logged',
          },
        },
        error: null,
      })),
      level: 'warn',
      expectedDbCode: 'unclassified',
      consoleMethod: 'warn',
    },
    {
      label: 'rejected PostgREST promise',
      write: () => postgrestLike(() => {
        throw new Error('secret detail should never be logged');
      }),
      level: 'error',
      expectedDbCode: 'unclassified',
      consoleMethod: 'error',
    },
    {
      label: 'synchronous throw with allowlisted code',
      write: () => {
        throw Object.assign(new Error('secret detail should never be logged'), { code: '42501' });
      },
      level: 'warn',
      expectedDbCode: '42501',
      consoleMethod: 'warn',
    },
  ])('logs structured failure without free-form text and returns persisted: false on $label', async ({
    write,
    level,
    expectedDbCode,
    consoleMethod,
  }) => {
    const spy = jest.spyOn(console, consoleMethod).mockImplementation(() => {});
    try {
      const outcome = await shared.recordFailureDiagnostic({
        service: 'integration-plugin-studio',
        correlationId: CORRELATION_ID,
        recordKind: 'plugin_studio_operation_report',
        level,
        write,
      });

      expect(outcome).toEqual({
        persisted: false,
        data: null,
        db_error_code: expectedDbCode,
      });
      expect(spy).toHaveBeenCalledTimes(1);
      const rawLine = spy.mock.calls[0][0];
      const parsed = JSON.parse(rawLine);
      expect(parsed).toMatchObject({
        level,
        event: 'edge.failure_diagnostic.write_failed',
        service: 'integration-plugin-studio',
        correlation_id: CORRELATION_ID,
        record_kind: 'plugin_studio_operation_report',
        db_error_code: expectedDbCode,
      });
      expect(rawLine).not.toContain('secret detail');
      expect(rawLine).not.toContain('SECRET_CUSTOM_CODE');
      expect(rawLine).not.toContain('unsafe free-form');
      expect(rawLine).not.toContain('pii@example.com');
    } finally {
      spy.mockRestore();
    }
  });

  test.each([
    'not-a-uuid-secret',
    '   ',
  ])('normalizes correlationId strictly as UUID-only for custom loggers (input=%j)', async (invalidCorrelationId) => {
    const customLogger = jest.fn();
    const outcome = await shared.recordFailureDiagnostic({
      service: 'integration-plugin-studio',
      correlationId: invalidCorrelationId,
      recordKind: 'plugin_studio_operation_report',
      logger: customLogger,
      write: () => postgrestLike(() => ({
        data: { ok: false, error: { code: 'request_not_pending' } },
        error: null,
      })),
    });

    expect(outcome).toEqual({
      persisted: false,
      data: null,
      db_error_code: 'request_not_pending',
    });
    expect(customLogger).toHaveBeenCalledTimes(1);
    const [level, event, context] = customLogger.mock.calls[0];
    expect(level).toBe('warn');
    expect(event).toBe('edge.failure_diagnostic.write_failed');
    expect(context.correlation_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(context.correlation_id).not.toBe(invalidCorrelationId);
    expect(JSON.stringify(context)).not.toContain('not-a-uuid-secret');
  });

  test('forwards valid traceId and UUID-only entityIds while dropping non-UUID PII', async () => {
    const customLogger = jest.fn();
    const traceId = '11112222333344445555666677778888';
    const shipmentId = '22222222-3333-4444-8555-666666666666';
    await shared.recordFailureDiagnostic({
      service: 'label-renderer',
      correlationId: CORRELATION_ID,
      traceId,
      entityIds: {
        organization_id: TENANT_ID,
        shipment_id: shipmentId,
        recipient_name: 'Alice Secret',
        customer_id: 'pii@example.com',
      },
      recordKind: 'label_bundle_upload_failure_decision',
      logger: customLogger,
      write: () => postgrestLike(() => ({ data: null, error: { code: '23505', message: 'secret' } })),
    });

    expect(customLogger).toHaveBeenCalledTimes(1);
    const [, , context] = customLogger.mock.calls[0];
    expect(context).toEqual({
      service: 'label-renderer',
      correlation_id: CORRELATION_ID,
      trace_id: traceId,
      organization_id: TENANT_ID,
      shipment_id: shipmentId,
      record_kind: 'label_bundle_upload_failure_decision',
      db_error_code: '23505',
    });
    expect(JSON.stringify(context)).not.toContain('Alice Secret');
    expect(JSON.stringify(context)).not.toContain('pii@example.com');
  });

  test('normalizes uppercase and 32-hex UUID correlationIds for custom loggers', async () => {
    const customLogger = jest.fn();
    await shared.recordFailureDiagnostic({
      service: 'integration-plugin-studio',
      correlationId: CORRELATION_ID.replaceAll('-', '').toUpperCase(),
      recordKind: 'plugin_studio_operation_report',
      logger: customLogger,
      write: () => postgrestLike(() => ({ data: null, error: { code: '23505' } })),
    });

    expect(customLogger).toHaveBeenCalledTimes(1);
    expect(customLogger.mock.calls[0][2].correlation_id).toBe(CORRELATION_ID);
  });
});

describe('integration-plugin-studio failure report persistence', () => {
  let compiledStudio;
  let sharedHelpers;
  let corsHelpers;
  let egress;
  let responseProjection;

  beforeAll(async () => {
    const source = fs.readFileSync(studioSourcePath, 'utf8');
    compiledStudio = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    sharedHelpers = await import(pathToFileURL(sharedModulePath).href);
    corsHelpers = await import(pathToFileURL(corsModulePath).href);
    egress = await import('../../../supabase/functions/api-caller/egress.mjs');
    responseProjection = await import('../../../supabase/functions/integration-plugin-studio/studio-response.mjs');
  });

  function loadStudio({ reportHandler, upsertResult = { data: { mapping_config_id: REPORT_ID }, error: null } }) {
    let handler;
    const logCalls = [];
    const logSpy = jest.fn((level, event, context) => {
      logCalls.push({ level, event, context });
      return { level, event, ...context };
    });

    const rpc = jest.fn((name, args) => {
      if (name === 'assert_capability_v1') return postgrestLike(() => ({ data: true, error: null }));
      if (name === 'integration_plugin_validate_config_v1') return postgrestLike(() => ({ data: true, error: null }));
      if (name === 'ui_me_v1') return postgrestLike(() => ({ data: { org: { id: TENANT_ID } }, error: null }));
      if (name === 'ui_settings_preview_v1') {
        return postgrestLike(() => ({
          data: { value: { domain_allowlist: ['*.example.invalid'], domain_denylist: [], header_allowlist: ['content-type'] } },
          error: null,
        }));
      }
      if (name === 'integration_plugin_redact_projection_v1') {
        return postgrestLike(() => ({ data: args.p_value, error: null }));
      }
      if (name === 'ui_upsert_mapping_artifact_v1') {
        return postgrestLike(() => upsertResult);
      }
      if (name === 'ui_create_mapping_operation_report_v1') {
        return postgrestLike(() => reportHandler(args));
      }
      throw new Error(`Unexpected actor RPC ${name}`);
    });

    const shared = {
      ...sharedHelpers,
      readEnv: (key) => (key.endsWith('CORS_ALLOW_ORIGINS') ? '' : key.endsWith('URL') ? 'https://database.example.test' : 'synthetic-anon'),
      extractToken: () => 'synthetic-token',
      parseRequestBody: async (req) => ({ json: await req.json() }),
      resolveCorrelationId: () => CORRELATION_ID,
      resolveTraceContext: () => ({ trace_id: CORRELATION_ID.replaceAll('-', '') }),
      logStructured: logSpy,
    };

    vm.runInNewContext(compiledStudio, {
      exports: {},
      Error,
      URL,
      Request,
      Response,
      Headers,
      console,
      Deno: { serve: (fn) => { handler = fn; } },
      require: (name) => {
        if (name.startsWith('npm:@supabase/')) return { createClient: () => ({ rpc }) };
        if (name === './_shared/mod.mjs') return shared;
        if (name === './_shared/cors.mjs') return corsHelpers;
        if (name === '../api-caller/egress.mjs') return egress;
        if (name === './studio-response.mjs') return responseProjection;
        if (name.startsWith('./studio-')) return {};
        throw new Error(`Unexpected import ${name}`);
      },
    });

    const invokeSave = async (body) => {
      const response = await handler(new Request('https://edge.example.test/integration-plugin-studio/save', {
        method: 'POST',
        headers: {
          authorization: 'Bearer synthetic-token',
          'content-type': 'application/json',
          'x-correlation-id': CORRELATION_ID,
        },
        body: JSON.stringify(body),
      }));
      return { status: response.status, json: await response.json() };
    };

    return { invokeSave, logCalls, logSpy, rpc };
  }

  test.each([
    {
      label: 'succeeds',
      reportHandler: () => ({ data: { id: REPORT_ID, status: 'failed' }, error: null }),
      expectedPersisted: true,
      expectedReport: { id: REPORT_ID, status: 'failed' },
      expectedDbCode: null,
    },
    {
      label: 'returns RPC error',
      reportHandler: () => ({ data: null, error: { code: '23505', message: 'secret report db message' } }),
      expectedPersisted: false,
      expectedReport: null,
      expectedDbCode: '23505',
    },
    {
      label: 'throws transport error',
      reportHandler: () => {
        throw new Error('secret report transport error');
      },
      expectedPersisted: false,
      expectedReport: null,
      expectedDbCode: 'unclassified',
    },
  ])('blocked save keeps 400 response, surfaces report_persisted, and logs when report RPC $label', async ({
    reportHandler,
    expectedPersisted,
    expectedReport,
    expectedDbCode,
  }) => {
    const studio = loadStudio({ reportHandler });
    const response = await studio.invokeSave({
      artifact: 'tabular_import',
      organization_id: TENANT_ID,
      target_schema: { required: ['missing_field'] },
      mapping_config: { fields: [] },
    });

    expect(response.status).toBe(400);
    expect(response.json.ok).toBe(false);
    expect(response.json.error).toEqual({
      code: 'mapping_studio.review.blocked',
      message: 'Submit blocked by review diagnostics.',
    });
    expect(response.json.report).toEqual(expectedReport);
    expect(response.json.report_persisted).toBe(expectedPersisted);
    expect(response.json.correlation_id).toBe(CORRELATION_ID);

    const failureLogs = studio.logCalls.filter((entry) => entry.event === 'edge.failure_diagnostic.write_failed');
    if (expectedPersisted) {
      expect(failureLogs).toHaveLength(0);
    } else {
      expect(failureLogs).toEqual([
        {
          level: 'warn',
          event: 'edge.failure_diagnostic.write_failed',
          context: {
            service: 'integration-plugin-studio',
            correlation_id: CORRELATION_ID,
            trace_id: CORRELATION_ID.replaceAll('-', ''),
            organization_id: TENANT_ID,
            record_kind: 'plugin_studio_operation_report',
            db_error_code: expectedDbCode,
          },
        },
      ]);
      expect(JSON.stringify(studio.logCalls)).not.toContain('secret report');
      expect(JSON.stringify(response.json)).not.toContain('secret report');
    }
  });

  test.each([
    {
      label: 'succeeds',
      reportHandler: () => ({ data: { id: REPORT_ID, status: 'failed' }, error: null }),
      expectedPersisted: true,
      expectedDbCode: null,
    },
    {
      label: 'returns RPC error',
      reportHandler: () => ({ data: null, error: { code: '42501', message: 'secret catch-all db detail' } }),
      expectedPersisted: false,
      expectedDbCode: '42501',
    },
    {
      label: 'throws transport error',
      reportHandler: () => {
        throw new Error('secret catch-all transport detail');
      },
      expectedPersisted: false,
      expectedDbCode: 'unclassified',
    },
  ])('catch-all save error keeps original 400 response, surfaces report_persisted, and logs when report RPC $label', async ({
    reportHandler,
    expectedPersisted,
    expectedDbCode,
  }) => {
    const studio = loadStudio({
      reportHandler,
      upsertResult: { data: null, error: { message: 'Direct artifact save rejected' } },
    });
    const response = await studio.invokeSave({
      artifact: 'tabular_import',
      organization_id: TENANT_ID,
      source_payload: { columns: ['tracking_number'], sample_rows: [{ tracking_number: 'TRK-1' }] },
      mapping_config: { fields: [{ target_field: 'tracking_number', source_column: 'tracking_number' }] },
      save_mode: 'direct',
    });

    expect(response.status).toBe(400);
    expect(response.json.code).toBe('edge.integration_plugin_studio.failed');
    expect(response.json.message).toBe('Direct artifact save rejected');
    expect(response.json.correlation_id).toBe(CORRELATION_ID);
    expect(response.json.report_persisted).toBe(expectedPersisted);

    const failureLogs = studio.logCalls.filter((entry) => entry.event === 'edge.failure_diagnostic.write_failed');
    if (expectedPersisted) {
      expect(failureLogs).toHaveLength(0);
    } else {
      expect(failureLogs).toEqual([
        {
          level: 'warn',
          event: 'edge.failure_diagnostic.write_failed',
          context: {
            service: 'integration-plugin-studio',
            correlation_id: CORRELATION_ID,
            trace_id: CORRELATION_ID.replaceAll('-', ''),
            organization_id: TENANT_ID,
            record_kind: 'plugin_studio_operation_report',
            db_error_code: expectedDbCode,
          },
        },
      ]);
      expect(JSON.stringify(studio.logCalls)).not.toContain('secret catch-all');
      expect(JSON.stringify(response.json)).not.toContain('secret catch-all');
    }
  });
});

describe('failure diagnostic workaround regression guard (#627)', () => {
  test('integration-plugin-studio and tenant_signup route all failure writes through recordFailureDiagnostic with zero swallowed catches', () => {
    const studioSource = fs.readFileSync(studioSourcePath, 'utf8');
    const tenantSignupSource = fs.readFileSync(tenantSignupSourcePath, 'utf8');

    expect(findSwallowedDiagnosticWorkarounds(studioSourcePath, studioSource)).toEqual([]);
    expect(findSwallowedDiagnosticWorkarounds(tenantSignupSourcePath, tenantSignupSource)).toEqual([]);

    expect(studioSource).toContain('recordFailureDiagnostic');
    expect(studioSource).toContain('persistFailureOperationReport');
    expect((studioSource.match(/await persistFailureOperationReport\(/g) || [])).toHaveLength(4);

    expect(tenantSignupSource).toContain('recordFailureDiagnostic');
    expect(tenantSignupSource).toMatch(/recordFailureDiagnostic\(\{[\s\S]*tenant_signup_request_record_error_v1/);

    const apiGatewaySource = fs.readFileSync(
      path.join(repoRoot, 'supabase', 'functions', 'api-gateway', 'index.ts'),
      'utf8',
    );
    expect(apiGatewaySource).not.toMatch(/invokeSupabaseRpcWithAuthFallback\([\s\S]*?\)\.catch\(\(\)\s*=>\s*null\)/);

    const labelRendererSource = fs.readFileSync(
      path.join(repoRoot, 'supabase', 'functions', 'label-renderer', 'index.ts'),
      'utf8',
    );
    expect(labelRendererSource).not.toMatch(/catch\s*\([^)]*\)\s*\{\s*\/\/\s*ignore\s*\}/);
  });

  test('regression guard detects reintroduced .catch(() => null) and empty catch workarounds', () => {
    const studioWorkaround = `
      const report = await persistOperationReport(client, payload).catch(() => null);
      try { await persistOperationReport(client, payload); } catch (_persistError) {}
    `;
    const tenantSignupWorkaround = `
      try { await client.rpc("tenant_signup_request_record_error_v1", {}); } catch {}
    `;

    expect(findSwallowedDiagnosticWorkarounds('studio-fixture.ts', studioWorkaround).map((v) => v.kind)).toEqual([
      'swallowed_catch_null',
      'empty_catch_block',
    ]);
    expect(findSwallowedDiagnosticWorkarounds('tenant-fixture.ts', tenantSignupWorkaround).map((v) => v.kind)).toEqual([
      'empty_catch_block',
    ]);
  });
});
