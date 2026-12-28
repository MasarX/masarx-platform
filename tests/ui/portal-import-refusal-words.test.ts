import ar from "../../apps/portal/messages/areas/ar/import.json";
import en from "../../apps/portal/messages/areas/en/import.json";
import { uploadErrorKey } from "../../apps/portal/app/imports/new/_parts/words";

const refused = (reason: string) =>
  Object.assign(
    new Error(
      `tabular_import_prepare_v1 organizations cannot be imported here: ${reason}`,
    ),
    { code: "42501" },
  );

test("a table that cannot be imported gets its own sentence, not a request to sign in", () => {
  expect(uploadErrorKey(refused("only platform staff can import it"))).toBe(
    "platformOnly",
  );
  expect(uploadErrorKey(refused("it belongs to the whole organization"))).toBe(
    "organizationOnly",
  );
});

test.each([
  ["en", en],
  ["ar", ar],
])("the refusals have words in %s", (_locale, catalog) => {
  const { errors, problems } = catalog as unknown as {
    errors: Record<string, string>;
    problems: Record<string, string> & { any: Record<string, string> };
  };
  expect(
    [
      errors.platformOnly,
      errors.organizationOnly,
      problems.record_outside_organization,
    ].every(Boolean),
  ).toBe(true);
  expect(problems.any.record_outside_organization).toContain("{field}");
});
