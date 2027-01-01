import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { withConsoleConfig } from "../../../app-context";
import { TenantUserInviteForm } from "../invite-form";
import { loadInviteOptions } from "./options";

export default withConsoleConfig(async ({ appBasePath }) => {
  const t = await getTranslations("ui.tenantUsers");
  const result = await loadInviteOptions();
  return (
    <section className="space-y-6" data-testid={`console-tenant-user-invite-${result.state}`}>
      <Link className="inline-flex min-h-6 items-center text-sm text-ui-accent underline underline-offset-4"
        href={`${appBasePath}/resources/users`}>{t("back")}</Link>
      <div className="flex flex-wrap items-center justify-between gap-4">
        <h1 className="text-2xl font-semibold text-ui-ink">{t("invite")}</h1>
        {result.state === "ready" && (
          <Link className="inline-flex min-h-6 items-center text-sm text-ui-accent underline underline-offset-4"
            href={`${appBasePath}/resources/users/invite/bulk`}>{t("bulkInvite")}</Link>
        )}
      </div>
      {result.state === "ready"
        ? <TenantUserInviteForm endpoint={`${appBasePath}/api/tenant-user-invite`} options={result.options} />
        : <p role="alert">{t(result.message)}</p>}
    </section>
  );
});
