/** @jest-environment node */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const getVerifiedAccessToken = jest.fn();
const rpc = jest.fn();
const inviteForm = jest.fn();
const bulkForm = jest.fn();
jest.mock("@masarx/auth", () => ({ getVerifiedAccessToken }));
jest.mock("next-intl/server", () => ({ getTranslations: async () => (key: string) => key }), { virtual: true });
jest.mock("../../apps/console/app/app-context", () => ({
  withConsoleConfig: (render: (context: { appBasePath: string }) => unknown) =>
    () => render({ appBasePath: "/console" }),
}));
jest.mock("../../apps/console/app/resources/users/invite-form", () => ({ TenantUserInviteForm: inviteForm }));
jest.mock("../../apps/console/app/resources/users/bulk-invite-form", () => ({ BulkTenantUserInviteForm: bulkForm }));
import BulkPage from "../../apps/console/app/resources/users/invite/bulk/page";
import Page from "../../apps/console/app/resources/users/invite/page";

const options = {
  user_types: [{ value: "account_manager", label: "Account manager", scope_type: "tenant" }],
  roles: [{ id: "reader-role", name: "Reader" }], clients: [], senders: [],
};
beforeEach(() => {
  jest.resetAllMocks();
  getVerifiedAccessToken.mockResolvedValue({ client: { rpc }, user: { id: "verified-user" }, error: null });
  rpc.mockResolvedValue({ data: options, error: null });
  inviteForm.mockImplementation(() => createElement("form", { "data-testid": "tenant-user-invite" }));
});

test("marks verified options ready and preserves the configured endpoint and form", async () => {
  const html = renderToStaticMarkup(await Page({}));
  expect(html).toContain('data-testid="console-tenant-user-invite-ready"');
  expect(html).toContain('data-testid="tenant-user-invite"');
  expect(html).toContain('href="/console/resources/users/invite/bulk"');
  expect(getVerifiedAccessToken).toHaveBeenCalledWith({ allowCookieSet: false });
  expect(rpc).toHaveBeenCalledWith("tenant_user_invite_options_v1");
  expect(inviteForm.mock.calls[0][0]).toEqual({ endpoint: "/console/api/tenant-user-invite", options });
});

test.each(["user_types", "roles"])("shows a recoverable empty state instead of empty %s choices", async (key) => {
  rpc.mockResolvedValue({ data: { ...options, [key]: [] }, error: null });
  const html = renderToStaticMarkup(await Page({}));
  expect(html).toContain('data-testid="console-tenant-user-invite-no-options"');
  expect(html).toContain('role="alert">noOptions');
  expect(html).toContain('href="/console/resources/users"');
  expect(inviteForm).not.toHaveBeenCalled();
});

test.each([
  { user: null, error: null },
  { user: { id: "unverified-user" }, error: new Error("verification failed") },
])("requires verified authentication before loading options: %p", async (identity) => {
  getVerifiedAccessToken.mockResolvedValue({ client: { rpc }, ...identity });
  const html = renderToStaticMarkup(await Page({}));
  expect(html).toContain('data-testid="console-tenant-user-invite-auth-required"');
  expect(rpc).not.toHaveBeenCalled();
  expect(inviteForm).not.toHaveBeenCalled();
});

test.each([
  [{ data: null, error: { code: "42501" } }, "forbidden", "forbidden"],
  [{ data: null, error: { code: "XX000" } }, "unexpected-error", "unexpectedError"],
  [{ data: null, error: null }, "unexpected-error", "unexpectedError"],
])("does not disguise unavailable options as ready: %p (case %#)", async (result, state, message) => {
  rpc.mockResolvedValue(result);
  const html = renderToStaticMarkup(await Page({}));
  expect(html).toContain(`data-testid="console-tenant-user-invite-${state}"`);
  expect(html).toContain(`role="alert">${message}`);
  expect(inviteForm).not.toHaveBeenCalled();
});

test("bulk preparation uses the configured endpoint only with authorized options", async () => {
  bulkForm.mockImplementation(() => createElement("form"));
  const html = renderToStaticMarkup(await BulkPage({}));
  expect(html).toContain('data-testid="console-tenant-user-bulk-invite-ready"');
  expect(html).toContain('href="/console/resources/users/invite"');
  expect(bulkForm.mock.calls[0][0]).toEqual({ endpoint: "/console/api/tenant-user-invites/bulk" });
});

test.each([
  [{ data: null, error: { code: "42501" } }, "forbidden"],
  [{ data: { ...options, roles: [] } }, "no-options"],
  [{ data: {} }, "unexpected-error"],
])("hides the bulk link and rejects direct navigation without usable options %#", async (result, state) => {
  rpc.mockResolvedValue(result);
  expect(renderToStaticMarkup(await Page({}))).not.toContain("/invite/bulk");
  const html = renderToStaticMarkup(await BulkPage({}));
  expect(html).toContain(`data-testid="console-tenant-user-bulk-invite-${state}"`);
  expect(bulkForm).not.toHaveBeenCalled();
});
