jest.mock('pg', () => ({ Client: jest.fn() }));

const { Client } = require('pg');
const { withMarketingLeadFixture } = require('../../integration/helpers/marketing-lead-fixture');

let db;
let check;

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    DATABASE_URL: 'postgresql://127.0.0.1/fixture',
    SUPABASE_URL: 'http://127.0.0.1',
  });
  db = {
    connect: jest.fn().mockResolvedValue(undefined),
    query: jest.fn().mockResolvedValue({ rows: [] }),
    end: jest.fn().mockResolvedValue(undefined),
  };
  Client.mockReturnValue(db);
  check = jest.fn().mockResolvedValue(undefined);
});

afterEach(() => {
  Client.mockReset();
  jest.restoreAllMocks();
});

test('reports the check failure alongside transaction, rollback and close failures', async () => {
  const checkError = new Error('Check failed');
  const cleanupError = new Error('Fixture cleanup query failed');
  const rollbackError = new Error('Rollback failed');
  const closeError = new Error('Connection close failed');
  check.mockRejectedValueOnce(checkError);
  db.query.mockResolvedValueOnce({}).mockRejectedValueOnce(cleanupError).mockRejectedValueOnce(rollbackError);
  db.end.mockRejectedValueOnce(closeError);

  const failure = await withMarketingLeadFixture(check).catch((error) => error);

  expect(failure).toBeInstanceOf(AggregateError);
  expect(failure.cause).toBe(checkError);
  expect(failure.errors).toEqual([checkError, cleanupError, rollbackError, closeError]);
  expect(failure.message).toContain(checkError.message);
  expect(failure.message).toContain(cleanupError.message);
  expect(db.query).toHaveBeenLastCalledWith('ROLLBACK');
});

test('throws the original check failure when cleanup succeeds', async () => {
  const checkError = new Error('Check failed');
  check.mockRejectedValueOnce(checkError);

  await expect(withMarketingLeadFixture(check)).rejects.toBe(checkError);
  expect(db.query).toHaveBeenLastCalledWith('COMMIT');
  expect(db.end).toHaveBeenCalledTimes(1);
});

test('throws the transaction failure when the check passes', async () => {
  const cleanupError = new Error('Fixture cleanup query failed');
  db.query.mockResolvedValueOnce({}).mockRejectedValueOnce(cleanupError);

  await expect(withMarketingLeadFixture(check)).rejects.toBe(cleanupError);
  expect(db.query).toHaveBeenLastCalledWith('ROLLBACK');
  expect(db.end).toHaveBeenCalledTimes(1);
});

test('throws the close failure when the check and transaction pass', async () => {
  const closeError = new Error('Connection close failed');
  db.end.mockRejectedValueOnce(closeError);

  await expect(withMarketingLeadFixture(check)).rejects.toBe(closeError);
  expect(db.query).toHaveBeenLastCalledWith('COMMIT');
});

test('commits cleanup and closes the connection when both pass', async () => {
  await expect(withMarketingLeadFixture(check)).resolves.toBeUndefined();

  expect(check).toHaveBeenCalledWith(expect.objectContaining({ db }));
  expect(db.query).toHaveBeenNthCalledWith(1, 'BEGIN');
  expect(db.query).toHaveBeenLastCalledWith('COMMIT');
  expect(db.end).toHaveBeenCalledTimes(1);
});
