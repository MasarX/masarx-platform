import { createServerClient } from "@masarx/auth/server";
import { portalPage } from "../../_kit/portal-page";
import { PageHead, Screen } from "../../_kit/parts";
import { messages } from "../../../../shared/developer-onboarding/messages";
import { PortalSetup } from "./portal-setup";

export default portalPage(async ({ me, locale }) => {
  const t = messages(locale);
  const org = me?.org?.id;
  const actor = me?.user?.id;
  const type = me?.access_scope?.scope_type;
  const client = type === "client" ? me?.access_scope?.scope_id : null;
  if (!org || !actor || !(type === "tenant" || (type === "client" && client)))
    return (
      <Screen>
        <p role="alert">{t.denied}</p>
      </Screen>
    );
  const scope = { p_org: org, p_client: client ?? null };
  const { data, error } = await createServerClient({
    allowCookieSet: false,
  }).rpc("developer_scope_v1", scope);
  if (error || data !== true)
    return (
      <Screen>
        <p role="alert">{error?.code === "42501" || !error ? t.denied : t.failed}</p>
      </Screen>
    );
  return (
    <Screen>
      <PageHead title={t.title} />
      <PortalSetup key={[actor, org, client].join("/")} actor={actor} locale={locale} scope={scope} />
    </Screen>
  );
});
