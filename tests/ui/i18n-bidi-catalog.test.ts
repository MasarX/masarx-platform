import consoleAr from "../../apps/console/messages/ar.json";
import consoleEn from "../../apps/console/messages/en.json";
import portalAr from "../../apps/portal/messages/ar.json";
import portalEn from "../../apps/portal/messages/en.json";
import sharedAr from "../../packages/config/messages/ar.json";
import sharedEn from "../../packages/config/messages/en.json";

function keysWithBidiControls(value: unknown, path = ""): string[] {
  if (typeof value === "string") return /\p{Bidi_Control}/u.test(value) ? [path] : [];
  if (typeof value !== "object" || value === null) return [];

  return Object.entries(value).flatMap(([key, child]) =>
    keysWithBidiControls(child, path ? path + "." + key : key)
  );
}

test.each([
  { path: "apps/console/messages/ar.json", messages: consoleAr },
  { path: "apps/console/messages/en.json", messages: consoleEn },
  { path: "apps/portal/messages/ar.json", messages: portalAr },
  { path: "apps/portal/messages/en.json", messages: portalEn },
  { path: "packages/config/messages/ar.json", messages: sharedAr },
  { path: "packages/config/messages/en.json", messages: sharedEn },
])("$path has no bidirectional controls in message values", ({ messages }) => {
  expect(keysWithBidiControls(messages)).toEqual([]);
});
