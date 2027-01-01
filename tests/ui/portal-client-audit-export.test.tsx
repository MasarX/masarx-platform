import { act, fireEvent, screen } from "@testing-library/react";
import { renderPortal } from "./portal-test-utils";
import { AuditExplorer } from "../../apps/portal/app/audit/_parts/audit-explorer";
import ar from "../../apps/portal/messages/areas/ar/client-audit.json";
import en from "../../apps/portal/messages/areas/en/client-audit.json";
import { downloadBlob } from "../../packages/ui/src/file-download";

jest.mock("../../packages/ui/src/file-download", () => ({
  downloadBlob: jest.fn(),
}));

const id = "abcdafff-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const originalFetch = global.fetch;
const fetchJob = jest.fn();
const progress = (status: string) => ({
  status: 202,
  json: async () => ({ id, status }),
});

beforeEach(() => {
  jest.useFakeTimers();
  global.fetch = fetchJob.mockReset().mockResolvedValueOnce(progress("queued"));
});
afterEach(() => {
  jest.useRealTimers();
  jest.clearAllMocks();
  global.fetch = originalFetch;
});

async function start(locale: "en" | "ar") {
  const clientAudit = locale === "ar" ? ar : en;
  const view = await renderPortal(
    <div dir={locale === "ar" ? "rtl" : "ltr"}>
      <AuditExplorer
        rows={[]}
        options={{}}
        filters={{ q: "sent" }}
        nextHref={null}
        error={false}
      />
    </div>,
    {
      locale,
      scopeType: "client",
      scopeId: id,
      capabilities: ["client_audit.read"],
    },
  );
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: clientAudit.csv }));
  });
  expect(screen.getByRole("status")).toHaveTextContent(clientAudit.queued);
  expect(
    screen.getByRole("button", { name: clientAudit.jsonl }),
  ).toBeDisabled();
  return view;
}
const tick = () =>
  act(async () => {
    await jest.advanceTimersToNextTimerAsync();
  });

test("announces progress and downloads the exact attachment once", async () => {
  const blob = new Blob(["csv"]);
  fetchJob.mockResolvedValueOnce(progress("running")).mockResolvedValueOnce({
    status: 200,
    ok: true,
    headers: { get: () => 'attachment; filename="audit.csv"' },
    blob: async () => blob,
  });
  await start("en");
  expect(JSON.parse(fetchJob.mock.calls[0][1].body)).toEqual({
    filters: { q: "sent" },
    format: "csv",
  });
  await tick();
  expect(screen.getByRole("status")).toHaveTextContent(en.running);
  expect(downloadBlob).not.toHaveBeenCalled();
  await tick();
  expect(fetchJob.mock.calls[2][0]).toBe("/portal/api/audit/export?id=" + id);
  expect(screen.getByRole("status")).toHaveTextContent(en.downloaded);
  expect(downloadBlob).toHaveBeenCalledWith(blob, "audit.csv");
  expect(downloadBlob).toHaveBeenCalledTimes(1);
});

test.each([
  [410, ar.expired],
  [403, ar.deniedExport],
  [422, ar.narrowFilters],
  [500, ar.exportFailed],
] as const)(
  "announces %i in Arabic and re-enables export",
  async (status, message) => {
    fetchJob.mockResolvedValueOnce({ status });
    await start("ar");
    await tick();
    expect(screen.getByRole("alert")).toHaveTextContent(message);
    expect(screen.getByRole("button", { name: ar.csv })).toBeEnabled();
    expect(downloadBlob).not.toHaveBeenCalled();
  },
);

test("stops checking when navigating away", async () => {
  const view = await start("en");
  view.unmount();
  await tick();
  expect(fetchJob).toHaveBeenCalledTimes(1);
});
