import {
  resolveCapabilityCandidates,
  resolveUserByCapability,
} from "../../e2e/utils/capability-user";

type FixtureUser = { email: string };

describe("resolveCapabilityCandidates", () => {
  test("does not select an operator fallback when an app-scoped fixture exists", () => {
    const scoped = { email: "client@example.invalid", scope_type: "client" };
    const fallback = { email: "operator@example.invalid", scope_type: "tenant" };

    expect(
      resolveCapabilityCandidates({
        users: [scoped, fallback],
        scopeTypes: ["client", "sender"],
        fallbackUsers: [fallback],
      }),
    ).toEqual([scoped]);
  });

  test("uses a fallback only when no app-scoped fixture exists", () => {
    const fallback = { email: "operator@example.invalid", scope_type: "tenant" };

    expect(
      resolveCapabilityCandidates({
        users: [fallback],
        scopeTypes: ["client", "sender"],
        fallbackUsers: [fallback],
      }),
    ).toEqual([fallback]);
  });
});

describe("resolveUserByCapability", () => {
  test("starts the bounded candidate pool before waiting for the first match", async () => {
    const users: FixtureUser[] = [
      { email: "first@example.invalid" },
      { email: "reader@example.invalid" },
      { email: "last@example.invalid" },
    ];
    const started: string[] = [];
    const pending = new Map<
      string,
      { resolve: (value: { me: { capabilities: string[] } }) => void }
    >();

    const lookup = (user: FixtureUser) => {
      started.push(user.email);
      return new Promise<{ me: { capabilities: string[] } }>((resolve) => {
        pending.set(user.email, { resolve });
      });
    };

    const resultPromise = resolveUserByCapability({
      users,
      capability: "settings.request",
      wantsCapability: false,
      maxConcurrent: 3,
      fetchContext: lookup,
    });
    await Promise.resolve();

    expect(started).toEqual(users.map((user) => user.email));
    pending
      .get(users[0]!.email)!
      .resolve({ me: { capabilities: ["settings.request"] } });
    pending.get(users[1]!.email)!.resolve({ me: { capabilities: [] } });
    pending
      .get(users[2]!.email)!
      .resolve({ me: { capabilities: ["settings.request"] } });

    await expect(resultPromise).resolves.toMatchObject({ user: users[1] });
  });

  test("keeps fixture order when multiple users match", async () => {
    const users: FixtureUser[] = [
      { email: "first@example.invalid" },
      { email: "second@example.invalid" },
    ];

    await expect(
      resolveUserByCapability({
        users,
        capability: "settings.request",
        wantsCapability: true,
        fetchContext: async () => ({
          me: { capabilities: ["settings.request"] },
        }),
      }),
    ).resolves.toMatchObject({ user: users[0] });
  });

  test("bounds concurrent fixture lookups", async () => {
    const users: FixtureUser[] = [
      { email: "first@example.invalid" },
      { email: "second@example.invalid" },
      { email: "third@example.invalid" },
    ];
    const started: string[] = [];
    const pending = new Map<
      string,
      { resolve: (value: { me: { capabilities: string[] } }) => void }
    >();

    const resultPromise = resolveUserByCapability({
      users,
      capability: "settings.request",
      wantsCapability: false,
      maxConcurrent: 2,
      fetchContext: (user) => {
        started.push(user.email);
        return new Promise((resolve) => pending.set(user.email, { resolve }));
      },
    });
    await Promise.resolve();
    expect(started).toEqual([users[0]!.email, users[1]!.email]);

    pending
      .get(users[0]!.email)!
      .resolve({ me: { capabilities: ["settings.request"] } });
    await Promise.resolve();
    await Promise.resolve();
    pending
      .get(users[1]!.email)!
      .resolve({ me: { capabilities: ["settings.request"] } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(started).toEqual(users.map((user) => user.email));
    pending.get(users[2]!.email)!.resolve({ me: { capabilities: [] } });
    await expect(resultPromise).resolves.toMatchObject({ user: users[2] });
  });

  test("returns an earlier match without waiting for later fixtures", async () => {
    const users: FixtureUser[] = [
      { email: "first@example.invalid" },
      { email: "match@example.invalid" },
      { email: "hung@example.invalid" },
    ];
    const pending = new Map<
      string,
      { resolve: (value: { me: { capabilities: string[] } }) => void }
    >();
    const signals = new Map<string, AbortSignal>();

    const resultPromise = resolveUserByCapability({
      users,
      capability: "settings.request",
      wantsCapability: true,
      fetchContext: (user, signal) => {
        signals.set(user.email, signal);
        return new Promise((resolve) => {
          pending.set(user.email, { resolve });
        });
      },
    });
    await Promise.resolve();

    pending.get(users[0]!.email)!.resolve({ me: { capabilities: [] } });
    pending.get(users[1]!.email)!.resolve({
      me: { capabilities: ["settings.request"] },
    });

    await expect(resultPromise).resolves.toMatchObject({ user: users[1] });
    expect(signals.get(users[2]!.email)?.aborted).toBe(true);
    pending.get(users[2]!.email)!.resolve({ me: { capabilities: [] } });
  });

  test("returns a later capability denial without waiting for earlier probes", async () => {
    const users: FixtureUser[] = [
      { email: "slow-admin@example.invalid" },
      { email: "slow-operator@example.invalid" },
      { email: "reader@example.invalid" },
    ];
    const pending = new Map<
      string,
      { resolve: (value: { me: { capabilities: string[] } }) => void }
    >();
    const signals = new Map<string, AbortSignal>();

    const resultPromise = resolveUserByCapability({
      users,
      capability: "settings.request",
      wantsCapability: false,
      maxConcurrent: 3,
      fetchContext: (user, signal) => {
        signals.set(user.email, signal);
        return new Promise((resolve) => {
          pending.set(user.email, { resolve });
        });
      },
    });
    await Promise.resolve();

    pending.get(users[2]!.email)!.resolve({ me: { capabilities: [] } });

    await expect(resultPromise).resolves.toMatchObject({ user: users[2] });
    expect(signals.get(users[0]!.email)?.aborted).toBe(true);
    expect(signals.get(users[1]!.email)?.aborted).toBe(true);
    pending.get(users[0]!.email)!.resolve({
      me: { capabilities: ["settings.request"] },
    });
    pending.get(users[1]!.email)!.resolve({
      me: { capabilities: ["settings.request"] },
    });
  });

  test("starts the next probe after a full-capability wave and returns its denial", async () => {
    const users: FixtureUser[] = [
      { email: "admin-one@example.invalid" },
      { email: "admin-two@example.invalid" },
      { email: "admin-three@example.invalid" },
      { email: "admin-four@example.invalid" },
      { email: "reader@example.invalid" },
    ];
    const pending = new Map<
      string,
      { resolve: (value: { me: { capabilities: string[] } }) => void }
    >();
    const started: string[] = [];

    const resultPromise = resolveUserByCapability({
      users,
      capability: "settings.request",
      wantsCapability: false,
      maxConcurrent: 2,
      fetchContext: (user) => {
        started.push(user.email);
        return new Promise((resolve) => {
          pending.set(user.email, { resolve });
        });
      },
    });
    await Promise.resolve();
    expect(started).toEqual([users[0]!.email, users[1]!.email]);

    pending.get(users[0]!.email)!.resolve({
      me: { capabilities: ["settings.request"] },
    });
    pending.get(users[1]!.email)!.resolve({
      me: { capabilities: ["settings.request"] },
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(started).toEqual(users.slice(0, 4).map((user) => user.email));

    pending.get(users[2]!.email)!.resolve({
      me: { capabilities: ["settings.request"] },
    });
    pending.get(users[3]!.email)!.resolve({
      me: { capabilities: ["settings.request"] },
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(started).toEqual(users.map((user) => user.email));
    pending.get(users[4]!.email)!.resolve({ me: { capabilities: [] } });

    await expect(resultPromise).resolves.toMatchObject({ user: users[4] });
  });

  test("times out a hung earlier fixture before selecting a later match", async () => {
    jest.useFakeTimers();
    try {
      const users: FixtureUser[] = [
        { email: "hung@example.invalid" },
        { email: "reader@example.invalid" },
      ];
      const pending = new Map<
        string,
        { resolve: (value: { me: { capabilities: string[] } }) => void }
      >();

      const resultPromise = resolveUserByCapability({
        users,
        capability: "settings.request",
        wantsCapability: false,
        lookupTimeoutMs: 25,
        fetchContext: (user) =>
          new Promise((resolve) => {
            pending.set(user.email, { resolve });
          }),
      });
      await Promise.resolve();
      await Promise.resolve();

      pending.get(users[1]!.email)!.resolve({ me: { capabilities: [] } });
      await Promise.resolve();
      await Promise.resolve();
      jest.advanceTimersByTime(25);
      await Promise.resolve();
      await Promise.resolve();

      await expect(resultPromise).resolves.toMatchObject({ user: users[1] });
      pending.get(users[0]!.email)!.resolve({ me: { capabilities: [] } });
    } finally {
      jest.useRealTimers();
    }
  });

  test("aborts the underlying fixture lookup when its deadline expires", async () => {
    jest.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      const resultPromise = resolveUserByCapability({
        users: [{ email: "hung@example.invalid" }],
        capability: "settings.request",
        wantsCapability: false,
        lookupTimeoutMs: 25,
        fetchContext: (_user, receivedSignal) => {
          signal = receivedSignal;
          return new Promise(() => {});
        },
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(signal?.aborted).toBe(false);

      jest.advanceTimersByTime(25);
      await expect(resultPromise).resolves.toBeNull();
      expect(signal?.aborted).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });
});
