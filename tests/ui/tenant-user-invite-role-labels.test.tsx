// #2298: Console's user invite form names a seeded role template by its shared catalog label
// (`ui.resourceDetail.values.role_template`) in English and Arabic, and shows a tenant's own role name as stored,
// isolated in Arabic. `tenant_user_invite_options_v1` returns each role's id and name only, so a seeded role is known
// by its seeded English name. Labels only: the invite still sends the role id.
import { fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
// Exercise the real controls without initializing unrelated server pages from the UI barrel.
jest.mock("@masarx/ui", () => ({
  Button: jest.requireActual("../../packages/ui/src/button").Button,
  Input: jest.requireActual("../../packages/ui/src/input").Input,
  Select: jest.requireActual("../../packages/ui/src/select").Select,
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: jest.fn() }),
}));
import {
  TenantUserInviteForm,
  type InviteOptions,
} from "../../apps/console/app/resources/users/invite-form";
import en from "../../packages/config/messages/en.json";
import ar from "../../packages/config/messages/ar.json";

const CATALOGS = { en, ar };
const options: InviteOptions = {
  user_types: [
    {
      value: "account_manager",
      label: "Account Manager",
      scope_type: "tenant",
    },
  ],
  roles: [
    { id: "role-seeded", name: "Warehouse Operator" },
    { id: "role-custom", name: "Night Shift Lead" },
  ],
  clients: [],
  senders: [],
};

function show(locale: "en" | "ar") {
  return render(
    <NextIntlClientProvider locale={locale} messages={CATALOGS[locale]}>
      <TenantUserInviteForm
        endpoint="/api/tenant-user-invite"
        options={options}
      />
    </NextIntlClientProvider>,
  );
}

function roleOptions(locale: "en" | "ar") {
  const select = screen.getByLabelText(
    CATALOGS[locale].ui.tenantUsers.role,
  ) as HTMLSelectElement;
  return {
    select,
    byValue: (value: string) =>
      Array.from(select.options).find((option) => option.value === value)!,
  };
}

test.each(["en", "ar"] as const)(
  "names a seeded role template by its %s catalog label",
  (locale) => {
    show(locale);
    const label =
      CATALOGS[locale].ui.resourceDetail.values.role_template
        .warehouse_operator;
    expect(roleOptions(locale).byValue("role-seeded").textContent).toBe(label);
    if (locale === "ar") {
      expect(label).toMatch(/[\u0600-\u06FF]/);
      expect(
        screen.queryByRole("option", { name: "Warehouse Operator" }),
      ).not.toBeInTheDocument();
    }
  },
);

test("shows a custom role name as stored in English", () => {
  show("en");
  expect(roleOptions("en").byValue("role-custom").textContent).toBe(
    "Night Shift Lead",
  );
});

test("shows a custom role name as stored, isolated, in Arabic", () => {
  show("ar");
  expect(roleOptions("ar").byValue("role-custom").textContent).toBe(
    "\u2068Night Shift Lead\u2069",
  );
});

test("keeps the role id as the submitted value", () => {
  show("ar");
  const { select } = roleOptions("ar");
  fireEvent.change(select, { target: { value: "role-seeded" } });
  expect(select.value).toBe("role-seeded");
});
