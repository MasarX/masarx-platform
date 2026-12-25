const { readFileSync } = require("node:fs");
const tls = require("node:tls");
// The parser Client uses, so the resolved TLS options are checked without a database client.
const ConnectionParameters = require("pg/lib/connection-parameters");
const {
  SUPABASE_CA_PATH,
  libpqConnectionUrl,
  pgConnectionOptions,
} = require("../../../scripts/utils/pg-tls");

const dsn = (host, query = "") =>
  [
    "postgresql",
    "://",
    "user",
    ":",
    "synthetic",
    "@",
    host,
    "/postgres",
    query,
  ].join("");
const effectiveSsl = (url) =>
  new ConnectionParameters(pgConnectionOptions(url)).ssl;
const pinnedCa = readFileSync(SUPABASE_CA_PATH, "utf8");

describe("pg-tls", () => {
  const originalHost = process.env.PGHOST;
  afterEach(() => {
    if (originalHost === undefined) delete process.env.PGHOST;
    else process.env.PGHOST = originalHost;
  });

  test.each([
    "localhost:5432",
    "127.0.0.1:55432",
    "[::1]:5432",
    "db:5432",
    "supabase_db_synthetic:5432",
    "host.docker.internal:5432",
  ])("disposable host %s connects without TLS", (host) => {
    expect(effectiveSsl(dsn(host))).toBe(false);
    expect(effectiveSsl(dsn(host, "?sslmode=disable"))).toBe(false);
  });

  test("a disposable host keeps TLS when its URL asks for it", () => {
    expect(effectiveSsl(dsn("127.0.0.1", "?sslmode=verify-full"))).toEqual({});
  });

  test.each([
    "",
    "?sslmode=disable",
    "?sslmode=prefer",
    "?sslmode=no-verify",
    "?sslmode=require",
    "?ssl=0",
    "?sslmode=require&uselibpqcompat=true",
    "?sslmode=verify-full",
    "?sslmode=verify-full&sslmode=no-verify",
  ])(
    'a remote host is verified with the pinned and system CAs for "%s"',
    (query) => {
      const ssl = effectiveSsl(dsn("db.example.test:5432", query));
      expect(ssl.rejectUnauthorized).toBe(true);
      expect(ssl.checkServerIdentity).toBeUndefined();
      expect(ssl.ca).toEqual([...tls.rootCertificates, pinnedCa]);
    },
  );

  test("an explicit verify-full CA file is kept", () => {
    const url = dsn(
      "db.example.test",
      `?sslmode=verify-full&sslrootcert=${encodeURIComponent(SUPABASE_CA_PATH)}`,
    );
    expect(pgConnectionOptions(url)).toEqual({ connectionString: url });
    expect(effectiveSsl(url)).toEqual({ ca: pinnedCa });
    expect(libpqConnectionUrl(url)).toBe(url);
  });

  test("the host that pg really uses decides, not the one that looks local", () => {
    expect(
      effectiveSsl(dsn("localhost", "?host=db.example.test"))
        .rejectUnauthorized,
    ).toBe(true);
    expect(effectiveSsl(dsn("localhost.example.test")).rejectUnauthorized).toBe(
      true,
    );
    process.env.PGHOST = "db.example.test";
    expect(effectiveSsl("postgresql:///postgres").rejectUnauthorized).toBe(
      true,
    );
  });

  test("keeps the other connection parameters and never prints an invalid URL", () => {
    const { connectionString } = pgConnectionOptions(
      dsn("db.example.test:6543", "?hostaddr=192.0.2.10&sslmode=no-verify"),
    );
    expect(connectionString).toBe(
      dsn("db.example.test:6543", "?hostaddr=192.0.2.10"),
    );
    expect(() => pgConnectionOptions(dsn("db.example.test:notaport"))).toThrow(
      /^Invalid database URL$/,
    );
  });

  test("libpq URLs verify remote hosts and leave disposable ones alone", () => {
    const remote = new URL(
      libpqConnectionUrl(dsn("db.example.test", "?sslmode=no-verify")),
    );
    expect(remote.searchParams.get("sslmode")).toBe("verify-full");
    expect(remote.searchParams.get("sslrootcert")).toBe(SUPABASE_CA_PATH);
    expect(libpqConnectionUrl(dsn("127.0.0.1:55432", "?sslmode=disable"))).toBe(
      dsn("127.0.0.1:55432", "?sslmode=disable"),
    );
  });
});
