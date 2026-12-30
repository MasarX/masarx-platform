const { Pool } = require("pg");
const { randomUUID } = require("crypto");

const DATABASE_URL = String(process.env.DATABASE_URL || "").trim();
const describeIfDatabase = DATABASE_URL ? describe : describe.skip;

jest.setTimeout(30000);

describeIfDatabase("SCIM mutation concurrency regressions", () => {
  let pool;
  let fixture;

  const callMutation = async ({
    key,
    digest,
    operation,
    resourceId = null,
    payload,
  }) => {
    const connection = await pool.connect();
    try {
      const { rows } = await connection.query(
        `SELECT public.enterprise_scim_mutate_v1(
          $1::uuid, NULL, $2::text, $3::text, $4::text, $5::uuid, $6::jsonb
        ) AS result`,
        [
          fixture.organizationId,
          key,
          digest,
          operation,
          resourceId,
          JSON.stringify(payload),
        ],
      );
      return rows[0].result;
    } finally {
      connection.release();
    }
  };

  const invokeMutation = (
    connection,
    { key, digest, operation, resourceId = null, payload },
  ) =>
    connection
      .query(
        `SELECT public.enterprise_scim_mutate_v1(
        $1::uuid, NULL, $2::text, $3::text, $4::text, $5::uuid, $6::jsonb
      ) AS result`,
        [
          fixture.organizationId,
          key,
          digest,
          operation,
          resourceId,
          JSON.stringify(payload),
        ],
      )
      .then(({ rows }) => rows[0].result);

  // Keep the first transaction open after its mutation returns. The second
  // connection must then wait on the idempotency row or role advisory lock
  // until the first transaction commits, proving the calls overlap in SQL.
  const runOverlappingMutations = async (firstArgs, secondArgs) => {
    const firstConnection = await pool.connect();
    const secondConnection = await pool.connect();
    try {
      await firstConnection.query("BEGIN");
      const firstResult = await invokeMutation(firstConnection, firstArgs);
      await secondConnection.query("BEGIN");
      const secondResultPromise = invokeMutation(secondConnection, secondArgs);
      await new Promise((resolve) => setImmediate(resolve));
      await firstConnection.query("COMMIT");
      const secondResult = await secondResultPromise;
      await secondConnection.query("COMMIT");
      return [firstResult, secondResult];
    } catch (error) {
      await Promise.allSettled([
        firstConnection.query("ROLLBACK"),
        secondConnection.query("ROLLBACK"),
      ]);
      throw error;
    } finally {
      firstConnection.release();
      secondConnection.release();
    }
  };

  const createGroup = (suffix) =>
    callMutation({
      key: `scim-concurrency-create-${suffix}`,
      digest: suffix === "one" ? "b".repeat(64) : "c".repeat(64),
      operation: "group.create",
      payload: {
        external_id: `scim-concurrency-group-${suffix}`,
        display_name: `SCIM concurrency group ${suffix}`,
        role_key: fixture.roleKey,
        active: true,
        members: [{ value: fixture.userId }],
        reason: "concurrency_fixture",
      },
    });

  beforeAll(async () => {
    pool = new Pool({
      connectionString: DATABASE_URL,
      max: 4,
      connectionTimeoutMillis: 5000,
    });
  });

  beforeEach(async () => {
    fixture = {
      organizationId: randomUUID(),
      userId: randomUUID(),
      roleId: randomUUID(),
      roleKey: `scim_concurrency_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
      email: `scim-concurrency-${randomUUID()}@example.test`,
      slug: `scim-concurrency-${randomUUID().replace(/-/g, "").slice(0, 16)}`,
    };

    const connection = await pool.connect();
    try {
      await connection.query("BEGIN");
      await connection.query(
        `INSERT INTO public.organizations (id, name, slug)
         VALUES ($1::uuid, 'SCIM concurrency fixture', $2)`,
        [fixture.organizationId, fixture.slug],
      );
      await connection.query(
        `INSERT INTO public.users
           (id, organization_id, email, full_name, user_type, status, access_scope_type)
         VALUES ($1::uuid, $2::uuid, $3, 'SCIM concurrency user', 'ops_admin', 'active', 'tenant')`,
        [fixture.userId, fixture.organizationId, fixture.email],
      );
      await connection.query(
        `INSERT INTO public.rbac_roles (id, organization_id, key, name)
         VALUES ($1::uuid, $2::uuid, $3, 'SCIM concurrency role')`,
        [fixture.roleId, fixture.organizationId, fixture.roleKey],
      );
      const { rows: scimUsers } = await connection.query(
        `INSERT INTO public.enterprise_scim_users (organization_id, user_id, external_id, active)
         VALUES ($1::uuid, $2::uuid, $3, true)
         RETURNING id`,
        [
          fixture.organizationId,
          fixture.userId,
          `scim-concurrency-user-${fixture.userId}`,
        ],
      );
      fixture.scimUserId = scimUsers[0].id;
      await connection.query("COMMIT");
    } catch (error) {
      await connection.query("ROLLBACK");
      throw error;
    } finally {
      connection.release();
    }
  });

  afterEach(async () => {
    if (fixture?.organizationId) {
      await pool.query("DELETE FROM public.organizations WHERE id = $1::uuid", [
        fixture.organizationId,
      ]);
    }
  });

  afterAll(async () => {
    if (pool) await pool.end();
  });

  test("same-key concurrent retries commit one mutation and one audit row", async () => {
    const payload = {
      external_id: "scim-concurrent-retry-group",
      display_name: "SCIM concurrent retry group",
      role_key: fixture.roleKey,
      active: true,
      members: [{ value: fixture.userId }],
      reason: "concurrent_retry_fixture",
    };
    const [first, second] = await runOverlappingMutations(
      {
        key: "scim-concurrent-retry",
        digest: "a".repeat(64),
        operation: "group.create",
        payload,
      },
      {
        key: "scim-concurrent-retry",
        digest: "a".repeat(64),
        operation: "group.create",
        payload,
      },
    );

    expect(first.status).toBe(201);
    expect(second).toEqual(first);
    const { rows } = await pool.query(
      `SELECT
         (SELECT count(*)::int FROM public.enterprise_scim_groups
           WHERE organization_id = $1::uuid AND external_id = $2) AS groups,
         (SELECT count(*)::int FROM public.enterprise_scim_audit
           WHERE organization_id = $1::uuid AND idempotency_key = $3) AS audits,
         (SELECT count(*)::int FROM public.rbac_user_role_assignments
           WHERE organization_id = $1::uuid AND user_id = $4::uuid
             AND revoked_at IS NULL) AS assignments`,
      [
        fixture.organizationId,
        payload.external_id,
        "scim-concurrent-retry",
        fixture.userId,
      ],
    );
    expect(rows[0]).toEqual({ groups: 1, audits: 1, assignments: 1 });
  });

  test("replaying user.delete returns 204 without repeating deprovisioning side effects", async () => {
    const connection = await pool.connect();
    try {
      await connection.query(
        `INSERT INTO public.rbac_user_role_assignments
           (organization_id, user_id, role_id, metadata)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::jsonb)`,
        [
          fixture.organizationId,
          fixture.userId,
          fixture.roleId,
          JSON.stringify({ source: "scim", reason: "replay_fixture" }),
        ],
      );
    } finally {
      connection.release();
    }

    const mutation = {
      key: "scim-user-delete-replay",
      digest: "d".repeat(64),
      operation: "user.delete",
      resourceId: fixture.scimUserId,
      payload: { reason: "user_deleted" },
    };
    const first = await callMutation(mutation);
    const replay = await callMutation(mutation);

    expect(first).toEqual({ status: 204, body: {} });
    expect(replay).toEqual(first);

    const { rows } = await pool.query(
      `SELECT
         (SELECT status FROM public.users
           WHERE organization_id = $1::uuid AND id = $2::uuid) AS user_status,
         (SELECT active FROM public.enterprise_scim_users
           WHERE organization_id = $1::uuid AND id = $3::uuid) AS scim_active,
         (SELECT count(*)::int FROM public.rbac_user_role_assignments
           WHERE organization_id = $1::uuid AND user_id = $2::uuid
             AND role_id = $4::uuid AND revoked_at IS NULL) AS active_assignments,
         (SELECT count(*)::int FROM public.rbac_user_role_assignments
           WHERE organization_id = $1::uuid AND user_id = $2::uuid
             AND role_id = $4::uuid AND revoked_at IS NOT NULL) AS revoked_assignments,
         (SELECT count(*)::int FROM public.enterprise_scim_audit
           WHERE organization_id = $1::uuid AND operation = 'user.delete'
             AND idempotency_key = $5) AS audits,
         (SELECT count(*)::int FROM public.enterprise_scim_idempotency
           WHERE organization_id = $1::uuid AND idempotency_key = $5) AS claims`,
      [
        fixture.organizationId,
        fixture.userId,
        fixture.scimUserId,
        fixture.roleId,
        mutation.key,
      ],
    );
    expect(rows[0]).toEqual({
      user_status: "suspended",
      scim_active: false,
      active_assignments: 0,
      revoked_assignments: 1,
      audits: 1,
      claims: 1,
    });
  });

  test("concurrent removal of the last same-role groups revokes the assignment", async () => {
    const [first, second] = await Promise.all([
      createGroup("one"),
      createGroup("two"),
    ]);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    const firstGroupId = first.body.id;
    const secondGroupId = second.body.id;
    expect(firstGroupId).toEqual(expect.any(String));
    expect(secondGroupId).toEqual(expect.any(String));

    const [deletedFirst, deletedSecond] = await runOverlappingMutations(
      {
        key: "scim-concurrent-remove-one",
        digest: "b".repeat(64),
        operation: "group.delete",
        resourceId: firstGroupId,
        payload: { reason: "concurrent_remove_fixture" },
      },
      {
        key: "scim-concurrent-remove-two",
        digest: "c".repeat(64),
        operation: "group.delete",
        resourceId: secondGroupId,
        payload: { reason: "concurrent_remove_fixture" },
      },
    );
    expect(deletedFirst.status).toBe(204);
    expect(deletedSecond.status).toBe(204);

    const { rows } = await pool.query(
      `SELECT
         (SELECT count(*)::int FROM public.enterprise_scim_group_members
           WHERE organization_id = $1::uuid AND user_id = $2::uuid) AS memberships,
         (SELECT count(*)::int FROM public.rbac_user_role_assignments
           WHERE organization_id = $1::uuid AND user_id = $2::uuid
             AND role_id = $3::uuid AND revoked_at IS NULL) AS active_assignments,
         (SELECT count(*)::int FROM public.enterprise_scim_audit
           WHERE organization_id = $1::uuid AND operation = 'group.delete'
             AND idempotency_key IN ('scim-concurrent-remove-one', 'scim-concurrent-remove-two')) AS audits`,
      [fixture.organizationId, fixture.userId, fixture.roleId],
    );
    expect(rows[0]).toEqual({
      memberships: 0,
      active_assignments: 0,
      audits: 2,
    });
  });
});
