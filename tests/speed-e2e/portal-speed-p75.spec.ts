import { expect, test } from "@playwright/test";
import { measureSpeed } from "./measure-speed";

test.afterEach(async ({ request }) => {
  const response = await request.get("http://127.0.0.1:54321/__unexpected");
  await expect(response).toBeOK();
  expect(await response.json(), "Unexpected Portal speed fixture requests").toEqual({ unexpected: [] });
});

measureSpeed("portal-speed-p75", ["/tracking"], async page => {
  const input = page.getByRole("main").getByTestId("portal-tracking-input").filter({ visible: true });
  await expect(input).toBeEditable();
});
