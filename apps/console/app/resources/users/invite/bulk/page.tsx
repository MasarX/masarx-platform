import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { getVerifiedAccessToken } from "@masarx/auth";
import { withConsoleConfig } from "../../../../app-context";
import { BulkTenantUserInviteForm } from "../../bulk-invite-form";

export default withConsoleConfig(async ({ appBasePath }) => {
  const t = await getTranslations("ui.tenantUsers");
  const { client, user, error } = await getVerifiedAccessToken({
    allowCookieSet: false,
  });
  const options =
    !error && user ? await client.rpc("tenant_user_invite_options_v1") : null;
  const allowed = Boolean(options && !options.error);
  return (
    <section
      className="space-y-6"
      data-testid={`console-tenant-user-bulk-invite-${allowed ? "ready" : "forbidden"}`}
    >
      <Link
        className="text-sm text-ui-accent underline underline-offset-4"
        href={`${appBasePath}/resources/users/invite`}
      >
        {t("back")}
      </Link>
      <h1 className="text-2xl font-semibold text-ui-ink">{t("bulkInvite")}</h1>
      {allowed ? (
        <BulkTenantUserInviteForm
          endpoint={`${appBasePath}/api/tenant-user-invites/bulk`}
        />
      ) : (
        <p role="alert">{t("forbidden")}</p>
      )}
    </section>
  );
});
