import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { withConsoleConfig } from "../../../../app-context";
import { BulkTenantUserInviteForm } from "../../bulk-invite-form";
import { loadInviteOptions } from "../options";

export default withConsoleConfig(async ({ appBasePath }) => {
  const t = await getTranslations("ui.tenantUsers");
  const result = await loadInviteOptions();
  return (
    <section className="min-w-0 space-y-6" data-testid={`console-tenant-user-bulk-invite-${result.state}`}>
      <Link className="inline-flex min-h-6 items-center text-sm text-ui-accent underline underline-offset-4"
        href={`${appBasePath}/resources/users/invite`}>{t("backToInvite")}</Link>
      <h1 className="text-2xl font-semibold text-ui-ink">{t("bulkInvite")}</h1>
      {result.state === "ready"
        ? <BulkTenantUserInviteForm endpoint={`${appBasePath}/api/tenant-user-invites/bulk`} />
        : <p role="alert">{t(result.message)}</p>}
    </section>
  );
});
