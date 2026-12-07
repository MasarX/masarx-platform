import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page, type Response } from "@playwright/test";
import { Pool } from "pg";
import { captureRouteEvidence, readServedAppSha } from "./utils/evidence";
import { SHIPMENTS_PRINT_ACTION_KEY } from "./utils/print-action";
import { strictConsoleSignIn } from "./utils/strict-console-sign-in";

const { connection, fixtureDirectory } = require("../../scripts/ci-hosted/fieldops-fixture.cjs");

type Fixture = {
  account: { email: string; password: string };
  recipient: { name: string; phone: string; email: string; address: string };
  organizationId: string;
  shipmentId: string;
  boxId: string;
  templateId: string;
  tracking: string;
  barcode: string;
};

const route = "/resources/shipments";
const actions = "console-resource-table-bulk-actions";
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

test.use({ trace: "off", screenshot: "off", video: "off" });

function isRpc(response: Response, backend: string, rpc: string) {
  return response.url() === new URL(`/rest/v1/rpc/${rpc}`, backend).href && response.request().method() === "POST";
}

async function confirmPrint(page: Page, db: Pool, backend: string, anonKey: string, fixture: Fixture) {
  const [command, status] = await Promise.all([
    page.waitForResponse(response => isRpc(response, backend, "ui_execute_command_v1") &&
      response.request().postDataJSON()?.p_action_key === SHIPMENTS_PRINT_ACTION_KEY, { timeout: 20_000 }),
    page.waitForResponse(async response => {
      if (!isRpc(response, backend, "ui_get_workflow_run_output_status_v1") || !response.ok()) return false;
      const { print_async_request_id: requestId } = await response.json();
      return Number.isSafeInteger(requestId) && requestId < 0;
    }, { timeout: 25_000 }),
    page.getByTestId(`${actions}-confirm-submit`).click(),
  ]);
  expect(command.status()).toBe(200);
  expect(command.request().postDataJSON().p_selection_ids).toEqual([fixture.shipmentId]);
  const { workflow_run_id: runId } = await command.json();
  expect(runId).toMatch(uuid);
  expect(status.request().postDataJSON().p_workflow_run_id).toBe(runId);
  const { print_async_request_id: requestId } = await status.json();

  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM public.outbound_calls
     WHERE renderer_request_id = $1 AND context->>'organization_id' = $2
       AND body #>> '{print,workflow_run_id}' = $3 AND status = 'pending_edge'`,
    [requestId, fixture.organizationId, runId],
  );
  expect(rows).toHaveLength(1);

  // This runner pauses cron. Start the real leased worker for the job committed by the UI command.
  const workerJwt = await readFile(join(fixtureDirectory(), "label-worker.jwt"), "utf8");
  const worker = await fetch(new URL("/functions/v1/api-caller", backend), {
    method: "POST",
    headers: { apikey: anonKey, authorization: `Bearer ${workerJwt}`, "content-type": "application/json" },
    body: JSON.stringify({ job_id: rows[0].id }),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  await worker.body?.cancel();
  expect(worker.status).toBe(200);
  return runId as string;
}

test("operator prints and downloads a shipment label", async ({ context }, info) => {
  let fixture: Fixture;
  let db: Pool;
  let backend: string;
  let anonKey: string;
  try {
    const values = connection();
    backend = values.SUPABASE_URL;
    anonKey = values.SUPABASE_ANON_KEY;
    const fixtures = JSON.parse(await readFile(join(fixtureDirectory(), "console-label-print.json"), "utf8"));
    fixture = fixtures[info.project.name];
    expect(backend).toBe(process.env.SUPABASE_URL);
    expect(fixture.account.email).toBeTruthy();
    expect(fixture.account.password).toBeTruthy();
    db = new Pool({ connectionString: values.DATABASE_URL, connectionTimeoutMillis: 5_000, query_timeout: 5_000 });
  } catch {
    throw new Error("FIXTURE_UNAVAILABLE");
  }

  try {
    const servedSha = readServedAppSha("console");
    const page = await strictConsoleSignIn(context, fixture.account, route);
    const origin = new URL(page.url()).origin;
    let checkpoint = "shipment";
    try {
      const table = page.getByTestId("console-resource-table-root");
      const row = table.getByRole("row").filter({ has: page.getByText(fixture.tracking, { exact: true }) });
      const selection = row.getByRole("checkbox");
      await expect(selection).toBeEnabled();
      await selection.click();
      await expect(selection).toBeChecked();
      const print = page.getByTestId(`${actions}-action-${SHIPMENTS_PRINT_ACTION_KEY}`);
      await expect(print).toBeEnabled();

      checkpoint = "evidence";
      await captureRouteEvidence(page, print, { role: "ops_admin", route, servedSha });

      checkpoint = "confirm";
      await print.click();
      await expect(page.getByTestId(`${actions}-confirm-dialog`)).toBeVisible();

      checkpoint = "download";
      const backendOrigin = new URL(backend).origin;
      const [download, response, runId] = await Promise.all([
        page.waitForEvent("download", { timeout: 55_000 }),
        page.waitForResponse(candidate => {
          const url = new URL(candidate.url());
          return url.origin === backendOrigin && candidate.request().method() === "GET" &&
            url.pathname.startsWith(`/storage/v1/object/sign/labels/${fixture.organizationId}/labels/`);
        }, { timeout: 55_000 }),
        confirmPrint(page, db, backend, anonKey, fixture),
      ]);
      expect(context.pages()).toHaveLength(1);
      expect(new URL(page.url()).pathname).toBe(route);
      expect(download.url().startsWith(`blob:${origin}/`)).toBe(true);
      expect(response.status()).toBe(200);
      expect(await response.headerValue("content-type")).toMatch(/^application\/pdf(?:;|$)/i);
      const bytes = await readFile(await download.path());
      expect(bytes.length).toBeGreaterThan(5);
      expect(bytes.subarray(0, 5).toString("ascii")).toBe("%PDF-");

      checkpoint = "readbackrows";
      const { rows } = await db.query(
        `SELECT job.id, job.status, job.job_purpose, job.template_id, job.template_version,
                job.shipment_box_id, job.error_reason, job.completed_at IS NOT NULL AS completed,
                job.output_file_url, job.output_file_size_bytes,
                version.version_number, version.version_status, version.barcode, version.file_url,
                version.file_size_bytes, label.active_version_id = version.id AS is_current
         FROM public.label_jobs AS job
         JOIN public.workflow_run_steps AS step
           ON step.workflow_run_id = $1 AND step.handler_key = 'label_print_execute'
          AND COALESCE(
                NULLIF(step.operation_result #>> '{bundle,file_path}', ''),
                NULLIF(step.operation_result #>> '{execute,bundle,file_path}', '')
              ) = job.output_file_url
         LEFT JOIN public.label_versions AS version ON version.label_job_id = job.id
           AND version.organization_id = job.organization_id AND version.shipment_id = job.shipment_id
         LEFT JOIN public.labels AS label ON label.id = version.label_id AND label.shipment_id = job.shipment_id
         WHERE job.organization_id = $2 AND job.shipment_id = $3`,
        [runId, fixture.organizationId, fixture.shipmentId],
      );
      expect(rows).toHaveLength(1);
      const job = rows[0];
      checkpoint = "readbackid";
      expect(job.id).toMatch(uuid);
      const filename = job.id + ".pdf";
      const storageKey = `${fixture.organizationId}/labels/${filename}`;
      checkpoint = "readbackjob";
      // Default fresh_generation_required policy records fresh print jobs with job_purpose "reprint".
      expect({
        id: job.id, status: job.status, job_purpose: job.job_purpose, template_id: job.template_id,
        template_version: job.template_version, shipment_box_id: job.shipment_box_id,
        error_reason: job.error_reason, completed: job.completed, output_file_url: job.output_file_url,
        output_file_size_bytes: job.output_file_size_bytes,
      }).toEqual({
        id: job.id, status: "succeeded", job_purpose: "reprint", template_id: fixture.templateId,
        template_version: 1, shipment_box_id: fixture.boxId, error_reason: null, completed: true,
        output_file_url: storageKey, output_file_size_bytes: bytes.length,
      });
      checkpoint = "readbackversion";
      expect({
        version_number: job.version_number, version_status: job.version_status, barcode: job.barcode,
        file_url: job.file_url, file_size_bytes: job.file_size_bytes, is_current: job.is_current,
      }).toEqual({
        version_number: 1, version_status: "active", barcode: fixture.barcode, file_url: storageKey,
        file_size_bytes: bytes.length, is_current: true,
      });

      checkpoint = "filename";
      expect(new URL(response.url()).pathname).toBe(`/storage/v1/object/sign/labels/${storageKey}`);
      const downloadedName = download.suggestedFilename();
      expect(downloadedName).toBe(filename);
      const normalizedName = downloadedName.toLowerCase().replace(/[^a-z0-9]/g, "");
      for (const value of Object.values(fixture.recipient)) {
        expect(normalizedName).not.toContain(value.toLowerCase().replace(/[^a-z0-9]/g, ""));
      }
    } catch {
      throw new Error("ROUTE_ASSERTION_FAILED/console-label-print-" + checkpoint);
    }
  } finally {
    await db.end();
  }
});
