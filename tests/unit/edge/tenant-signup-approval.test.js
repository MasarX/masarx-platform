const path = require('path');
const { build } = require('esbuild');

// Supabase PostgrestFilterBuilder implements PromiseLike.then(), without
// Promise.catch(). Preserve that distinction in the RPC test double.
const postgrestResult = (result) => ({
  then(resolve, reject) {
    return Promise.resolve(result).then(resolve, reject);
  },
});

describe('tenant signup approval errors', () => {
  let approveTenantSignupRequest;

  beforeAll(async () => {
    const result = await build({
      entryPoints: [path.join(__dirname, '../../../supabase/functions/_shared/tenant_signup.ts')],
      bundle: true,
      write: false,
      platform: 'neutral',
      format: 'esm',
      target: 'es2022',
    });
    const moduleUrl = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
    ({ approveTenantSignupRequest } = await import(moduleUrl));
  });

  test.each([
    { recordingOutcome: 'recorded', rpcError: null, expectedDbCode: null },
    {
      recordingOutcome: 'rpc_error',
      rpcError: { code: '23505', message: 'secret diagnostic db detail' },
      expectedDbCode: '23505',
    },
    {
      recordingOutcome: 'rpc_error_unclassified',
      rpcError: { code: 'RAW_SECRET_CODE', message: 'secret diagnostic db detail' },
      expectedDbCode: 'unclassified',
    },
    { recordingOutcome: 'network_error', rpcError: null, expectedDbCode: 'unclassified' },
  ])(
    'preserves the review error and emits structured logs on failure when recording its diagnostic returns $recordingOutcome',
    async ({ recordingOutcome, rpcError, expectedDbCode }) => {
      const correlationId = '550e8400-e29b-41d4-a716-446655440627';
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      let diagnosticExecuted = false;
      const requestQuery = {
        select: jest.fn().mockReturnThis(),
        eq: jest.fn().mockReturnThis(),
        maybeSingle: jest.fn(() => postgrestResult({
          data: {
            id: 'request-id',
            status: 'pending',
            email: 'requester@example.com',
            full_name: 'Requester',
            organization_name: 'Example Organization',
          },
          error: null,
        })),
      };
      const serviceClient = {
        from: jest.fn(() => requestQuery),
        auth: {
          admin: {
            createUser: jest.fn().mockResolvedValue({ data: { user: { id: 'auth-user-id' } }, error: null }),
          },
        },
        rpc: jest.fn((name) => {
          if (name === 'tenant_signup_policy_v1') {
            return postgrestResult({
              data: { notifications: { requester_approved_email: false } },
              error: null,
            });
          }
          if (name === 'tenant_signup_review_apply_v1') {
            return postgrestResult({ data: null, error: { message: 'Organization provisioning failed' } });
          }
          if (name === 'tenant_signup_request_record_error_v1') {
            return {
              then(resolve, reject) {
                diagnosticExecuted = true;
                const result = recordingOutcome === 'network_error'
                  ? Promise.reject(new Error('Diagnostic transport unavailable secret detail'))
                  : Promise.resolve({
                    data: null,
                    error: rpcError,
                  });
                return result.then(resolve, reject);
              },
            };
          }
          throw new Error(`Unexpected RPC ${name}`);
        }),
      };

      try {
        await expect(approveTenantSignupRequest({
          serviceClient,
          requestId: 'request-id',
          reviewerUserId: 'reviewer-id',
          correlationId,
        })).resolves.toEqual({
          ok: false,
          error: { code: 'review_apply_failed', message: 'Organization provisioning failed' },
        });
        expect(diagnosticExecuted).toBe(true);
        expect(serviceClient.rpc).toHaveBeenCalledWith('tenant_signup_request_record_error_v1', {
          p_request_id: 'request-id',
          p_error_code: 'review_apply_failed',
          p_error_message: 'Organization provisioning failed',
          p_error_context: {
            stage: 'approve',
            invite_email_requested: false,
            invite_email_sent: false,
          },
        });

        expect(errorSpy).not.toHaveBeenCalled();
        if (recordingOutcome === 'recorded') {
          expect(warnSpy).not.toHaveBeenCalled();
        } else {
          expect(warnSpy).toHaveBeenCalledTimes(1);
          const rawLine = warnSpy.mock.calls[0][0];
          const record = JSON.parse(rawLine);
          expect(record).toMatchObject({
            level: 'warn',
            event: 'edge.failure_diagnostic.write_failed',
            service: 'tenant-signup',
            correlation_id: correlationId,
            record_kind: 'tenant_signup_review_failure',
            db_error_code: expectedDbCode,
          });
          expect(rawLine).not.toContain('secret diagnostic db detail');
          expect(rawLine).not.toContain('RAW_SECRET_CODE');
          expect(rawLine).not.toContain('Diagnostic transport unavailable');
        }
      } finally {
        warnSpy.mockRestore();
        errorSpy.mockRestore();
      }
    },
  );
});
