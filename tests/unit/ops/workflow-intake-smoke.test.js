const { runWorkflowIntakeSmoke } = require('../../../scripts/ops/gates/workflow-intake-smoke');

describe('workflow-intake-smoke', () => {
  const pinned = 'postgres://pinned.example/postgres';
  const fallback = 'postgres://raw.example/postgres';
  let client;
  let options;

  beforeEach(() => {
    client = {
      connect: jest.fn().mockResolvedValue(undefined),
      query: jest.fn(async sql => /SELECT workflow_intake_webhook/.test(sql)
        ? { rows: [{ ack: { status: 202, response_mode: 'async' } }] }
        : { rows: [] }),
      end: jest.fn().mockResolvedValue(undefined),
    };
    options = {
      env: { PG_CONN_STRING: pinned, DATABASE_URL: fallback, DB_CONNECT_TIMEOUT_MS: '1500' },
      clientFactory: jest.fn(() => client),
      uuidFactory: () => '00000000-0000-4000-8000-000000000000',
      logger: { log: jest.fn() },
    };
  });

  test.each([
    ['PG_CONN_STRING', pinned],
    ['DATABASE_URL', fallback],
  ])('checks readiness and accepts one 202 on the preferred %s connection', async (candidateName, connectionString) => {
    if (candidateName === 'DATABASE_URL') delete options.env.PG_CONN_STRING;
    await expect(runWorkflowIntakeSmoke(options)).resolves.toEqual({ attempts: 1, candidateName });
    expect(options.clientFactory).toHaveBeenCalledTimes(1);
    expect(options.clientFactory).toHaveBeenCalledWith({
      connectionString, connectionTimeoutMillis: 1500, query_timeout: 1500,
    });
    expect(client.connect).toHaveBeenCalledTimes(1);
    expect(client.query.mock.calls.map(([sql]) => sql)).toEqual([
      'SELECT 1', 'BEGIN',
      expect.stringContaining('INSERT INTO organizations'),
      expect.stringContaining('INSERT INTO clients'),
      expect.stringContaining('INSERT INTO mapping_configs'),
      expect.stringContaining('INSERT INTO webhook_sources'),
      expect.stringContaining('SELECT workflow_intake_webhook'),
      'ROLLBACK',
    ]);
    expect(client.end).toHaveBeenCalledTimes(1);
  });

  test('uses the shared candidate policy before connecting', async () => {
    options.env = { DATABASE_URL_DIRECT: fallback, DB_CONNECT_CANDIDATE_POLICY: 'shared-lane-safe' };
    await expect(runWorkflowIntakeSmoke(options)).rejects.toThrow('Missing eligible');
    expect(options.clientFactory).not.toHaveBeenCalled();
  });

  test('fails on the first transient connection error without trying another route', async () => {
    client.connect.mockRejectedValueOnce(new Error('Tenant or user not found'));
    await expect(runWorkflowIntakeSmoke(options)).rejects.toThrow('Tenant or user not found');
    expect(options.clientFactory).toHaveBeenCalledTimes(1);
    expect(client.connect).toHaveBeenCalledTimes(1);
    expect(client.query).not.toHaveBeenCalled();
    expect(client.end).toHaveBeenCalledTimes(1);
  });

  test('stops before BEGIN if readiness fails', async () => {
    client.query.mockRejectedValueOnce(new Error('connection timeout'));
    await expect(runWorkflowIntakeSmoke(options)).rejects.toThrow('connection timeout');
    expect(client.query.mock.calls).toEqual([['SELECT 1']]);
    expect(client.end).toHaveBeenCalledTimes(1);
  });

  test('keeps the intake failure visible when the connection also fails during rollback', async () => {
    client.query.mockImplementation(async sql => {
      if (/SELECT workflow_intake_webhook/.test(sql)) throw new Error('intake timeout');
      if (sql === 'ROLLBACK') throw new Error('disconnected');
      return { rows: [] };
    });
    await expect(runWorkflowIntakeSmoke(options)).rejects.toThrow('intake timeout. Rollback failed: disconnected');
    expect(client.end).toHaveBeenCalledTimes(1);
  });

  test.each([
    [undefined, 'Invalid/missing ack.status'],
    [{ status: 503 }, 'Unexpected ack.status=503'],
    [new Error('connection terminated'), 'connection terminated'],
  ])('rolls back a failed intake once and reports %s', async (ack, message) => {
    client.query.mockImplementation(async sql => {
      if (!/SELECT workflow_intake_webhook/.test(sql)) return { rows: [] };
      if (ack instanceof Error) throw ack;
      return { rows: [{ ack }] };
    });
    await expect(runWorkflowIntakeSmoke(options)).rejects.toThrow(message);
    expect(options.clientFactory).toHaveBeenCalledTimes(1);
    expect(client.connect).toHaveBeenCalledTimes(1);
    expect(client.query.mock.calls.filter(([sql]) => /SELECT workflow_intake_webhook/.test(sql))).toHaveLength(1);
    expect(client.query).toHaveBeenLastCalledWith('ROLLBACK');
    expect(client.end).toHaveBeenCalledTimes(1);
    expect(options.logger.log).not.toHaveBeenCalled();
  });
});
