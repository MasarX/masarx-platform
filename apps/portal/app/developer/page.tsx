import { portalPage } from "../_kit/portal-page";
import { ActionLink, Card, PageHead, Screen } from "../_kit/parts";

const curl =
  "curl --request GET --url https://sandbox.api.masarx.example/api/v1/shipments --header 'Authorization: Bearer $MASARX_API_KEY'";
const typescript =
  "const response = await fetch('https://sandbox.api.masarx.example/api/v1/shipments', { headers: { Authorization: `Bearer ${process.env.MASARX_API_KEY}` } });";

export default portalPage(async ({ t, appBasePath, me }) => {
  const scope =
    me?.access_scope?.scope_label ||
    me?.org?.name ||
    me?.access_scope?.scope_id ||
    t("developer.unknownScope");

  return (
    <Screen data-testid="portal-developer-hub">
      <PageHead title={t("developer.title")} sub={t("developer.intro")} />
      <Card title={t("developer.scope")}>
        <p className="text-sm text-ui-subtle">{scope}</p>
      </Card>
      <Card title={t("developer.sandbox")}>
        <div className="grid gap-3 md:grid-cols-2">
          <div>
            <h2 className="font-semibold">{t("developer.curl")}</h2>
            <pre
              dir="ltr"
              className="mt-2 overflow-auto rounded-lg bg-ui-highlight p-3 text-xs"
            >
              {curl}
            </pre>
          </div>
          <div>
            <h2 className="font-semibold">{t("developer.typescript")}</h2>
            <pre
              dir="ltr"
              className="mt-2 overflow-auto rounded-lg bg-ui-highlight p-3 text-xs"
            >
              {typescript}
            </pre>
          </div>
        </div>
      </Card>
      <div className="grid gap-3 md:grid-cols-3">
        <Card title={t("developer.pluginStudio")}>
          <ActionLink
            href={`${appBasePath}/integrations/mappings/new`}
            kind="line"
          >
            {t("developer.open")}
          </ActionLink>
        </Card>
        <Card title={t("developer.marketplace")}>
          <ActionLink href={`${appBasePath}/marketplace/network`} kind="line">
            {t("developer.open")}
          </ActionLink>
        </Card>
        <Card title={t("developer.webhooks")}>
          <ActionLink href={`${appBasePath}/integrations/mappings`} kind="line">
            {t("developer.open")}
          </ActionLink>
        </Card>
      </div>
    </Screen>
  );
});
