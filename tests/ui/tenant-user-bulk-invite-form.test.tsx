import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { NextIntlClientProvider } from "next-intl";
jest.mock("@masarx/ui/client", () => ({
  Button: jest.requireActual("../../packages/ui/src/button").Button,
  Input: jest.requireActual("../../packages/ui/src/input").Input,
}));
import { BulkTenantUserInviteForm } from "../../apps/console/app/resources/users/bulk-invite-form";
import en from "../../packages/config/messages/en.json";
import ar from "../../packages/config/messages/ar.json";

const endpoint = "/console/api/tenant-user-invites/bulk";
const originalFetch = global.fetch;
const upload = jest.fn();
const file = new File(["email,full_name,user_type,role_id"], "batch.csv", { type: "text/csv" });
beforeEach(() => { global.fetch = upload.mockReset(); });
afterEach(() => { global.fetch = originalFetch; });

// jsdom checks an internal FileList that user-event cannot populate during native constraint validation.
function submit(button: HTMLElement) {
  expect(button).toBeEnabled();
  expect(button).toHaveAttribute("type", "submit");
  fireEvent.submit(button.closest("form")!);
}

function show(locale = "en") {
  const messages = locale === "ar" ? ar : en;
  render(
    <NextIntlClientProvider locale={locale} messages={messages}>
      <BulkTenantUserInviteForm endpoint={endpoint} />
    </NextIntlClientProvider>,
  );
  const input = screen.getByLabelText(messages.ui.tenantUsers.bulkFile);
  const user = userEvent.setup();
  const choose = (selection: File) => user.upload(input, selection);
  return { input, choose, button: screen.getByRole("button"), status: screen.getByRole("status") };
}

test.each([["en", "2 rows passed validation. No invitations were sent."], ["ar", "اجتاز صفّان التحقق. لم تُرسل أي دعوات."]])(
  "validates a CSV once, isolates headers and clears a completed submission in %s", async (locale, expected) => {
    upload.mockResolvedValue({ status: 200, json: async () => ({
      batch_id: "ea53ab2d-c6b5-4142-ad93-1c90660a6846", count: 2,
    }) });
    const { input, choose, button, status } = show(locale);
    expect(button).toBeDisabled();
    expect(screen.getByText("email, full_name, user_type, role_id").tagName).toBe("BDI");
    expect(screen.getByText("access_scope_type, access_scope_id").tagName).toBe("BDI");
    await choose(file);
    submit(button);
    expect(input).toBeDisabled();
    expect(button).toBeDisabled();
    expect(upload).toHaveBeenCalledTimes(1);
    expect(upload).toHaveBeenCalledWith(endpoint, expect.objectContaining({
      body: file, method: "POST", headers: { "content-type": "text/csv" },
    }));
    await waitFor(() => expect(status).toHaveTextContent(expected));
    expect(input).toBeEnabled();
    expect(button).toBeDisabled();
    await choose(new File(["replacement"], "replacement.csv"));
    expect(status).toBeEmptyDOMElement();
  },
);

test("rejects empty files locally and identifies the invalid data row without echoing server details", async () => {
  const { choose, input, button, status } = show();
  await choose(new File([], "empty.csv"));
  expect(input).toHaveAttribute("aria-invalid", "true");
  expect(button).toBeDisabled();
  expect(upload).not.toHaveBeenCalled();
  upload.mockResolvedValue({ status: 400, json: async () => ({ code: "invalid_row", row: 7, details: "private" }) });
  await choose(file);
  submit(button);
  await waitFor(() => expect(status).toHaveTextContent("data row 7"));
  expect(status).not.toHaveTextContent("private");
  expect(button).toBeDisabled();
  await choose(new File(["corrected"], "corrected.csv"));
  expect(button).toBeEnabled();
  expect(input).not.toHaveAttribute("aria-invalid", "true");
});

test.each([
  [401, en.ui.tenantUsers.authRequired],
  [403, en.ui.tenantUsers.bulkDenied],
  [200, en.ui.tenantUsers.bulkFailed],
  [202, en.ui.tenantUsers.bulkFailed],
])("never claims validation on denied or incomplete responses (%s)", async (code, message) => {
  upload.mockResolvedValue({ status: code, json: async () => ({ ok: true, result: { count: 2 } }) });
  const { choose, button, status } = show();
  await choose(file);
  submit(button);
  await waitFor(() => expect(status).toHaveTextContent(message));
  expect(upload).toHaveBeenCalledTimes(1);
});
