import { resolveUserByCapability } from "../../e2e/utils/capability-user";

type FixtureUser = { email: string };

describe("resolveUserByCapability", () => {
  test("starts every candidate lookup before waiting for the first match", async () => {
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

    const resultPromise = resolveUserByCapability({
      users,
      capability: "settings.request",
      wantsCapability: true,
      fetchContext: (user) =>
        new Promise((resolve) => {
          pending.set(user.email, { resolve });
        }),
    });
    await Promise.resolve();

    pending.get(users[0]!.email)!.resolve({ me: { capabilities: [] } });
    pending.get(users[1]!.email)!.resolve({
      me: { capabilities: ["settings.request"] },
    });

    await expect(resultPromise).resolves.toMatchObject({ user: users[1] });
  });
});
