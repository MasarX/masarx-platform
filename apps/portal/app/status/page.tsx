import { createUiServerClient } from "@masarx/api/server";
import { portalPage } from "../_kit/portal-page";
type StatusPayload = {
  generated_at: string;
  overall_status: "unknown" | "operational" | "degraded" | "down";
  components: Array<{
    key: string;
    name: string;
    name_ar: string;
    status: StatusPayload["overall_status"];
    observed_at: string | null;
  }>;
  active_incidents: Array<{
    component_key: string;
    title: string;
    title_ar: string;
    started_at: string;
  }>;
  scheduled_maintenance: Array<{
    component_key: string;
    title: string;
    title_ar: string;
    starts_at: string;
    ends_at: string;
  }>;
};
const statusTone: Record<StatusPayload["overall_status"], string> = {
  unknown: "border-ui-border bg-ui-paper text-ui-muted",
  operational: "border-emerald-200 bg-emerald-50 text-emerald-800",
  degraded: "border-amber-200 bg-amber-50 text-amber-900",
  down: "border-red-200 bg-red-50 text-red-900",
};
export default portalPage(
  async ({ t, locale }) => {
    const payload = await createUiServerClient().rpc<StatusPayload>(
      "public_status_page_v1",
    );
    const status = payload ?? {
      generated_at: new Date().toISOString(),
      overall_status: "unknown" as const,
      components: [],
      active_incidents: [],
      scheduled_maintenance: [],
    };
    const arabic = locale.startsWith("ar");
    const label = (en: string, ar: string) => (arabic ? ar : en);
    const statusLabel = t(`status.statuses.${status.overall_status}`);
    return (
      <main
        className="mx-auto w-full max-w-4xl space-y-8"
        data-testid="public-status-page"
      >
        <header className="space-y-2">
          <p className="text-sm font-medium text-ui-muted">{t("status.brand")}</p>
          <h1 className="text-3xl font-semibold text-ui-ink">
            {t("status.title")}
          </h1>
          <p className="text-ui-muted">{t("status.subtitle")}</p>
        </header>
        <section
          className={`rounded-2xl border p-5 ${statusTone[status.overall_status]}`}
          aria-label={t("status.overall")}
        >
          <p className="text-sm font-medium">{t("status.overall")}</p>
          <p
            className="mt-1 text-2xl font-semibold"
            data-testid="public-status-overall"
          >
            {statusLabel}
          </p>
        </section>
        <section
          className="space-y-3"
          aria-labelledby="status-components-title"
        >
          <h2 id="status-components-title" className="text-xl font-semibold">
            {t("status.components")}
          </h2>
          <div className="grid gap-3 sm:grid-cols-2">
            {status.components.map((component) => (
              <article
                key={component.key}
                className="rounded-2xl border border-ui-border bg-ui-paper p-4"
              >
                <div className="flex items-start justify-between gap-3">
                  <h3 className="font-semibold">
                    {label(component.name, component.name_ar)}
                  </h3>
                  <span
                    className={`rounded-full border px-2 py-1 text-xs font-medium ${statusTone[component.status]}`}
                  >
                    {t(`status.statuses.${component.status}`)}
                  </span>
                </div>
              </article>
            ))}
          </div>
        </section>
        <section className="space-y-3" aria-labelledby="status-incidents-title">
          <h2 id="status-incidents-title" className="text-xl font-semibold">
            {t("status.incidents")}
          </h2>
          {status.active_incidents.length === 0 ? (
            <p className="text-ui-muted">{t("status.noIncidents")}</p>
          ) : (
            status.active_incidents.map((incident) => (
              <article
                key={`${incident.component_key}-${incident.started_at}`}
                className="rounded-2xl border border-red-200 bg-red-50 p-4 text-red-950"
              >
                <h3 className="font-semibold">
                  {label(incident.title, incident.title_ar)}
                </h3>
              </article>
            ))
          )}
        </section>
        <section
          className="space-y-3"
          aria-labelledby="status-maintenance-title"
        >
          <h2 id="status-maintenance-title" className="text-xl font-semibold">
            {t("status.maintenance")}
          </h2>
          {status.scheduled_maintenance.length === 0 ? (
            <p className="text-ui-muted">{t("status.noMaintenance")}</p>
          ) : (
            status.scheduled_maintenance.map((item) => (
              <article
                key={`${item.component_key}-${item.starts_at}`}
                className="rounded-2xl border border-ui-border bg-ui-paper p-4"
              >
                <h3 className="font-semibold">
                  {label(item.title, item.title_ar)}
                </h3>
                <p className="mt-2 text-xs text-ui-muted">
                  <time dateTime={item.starts_at}>
                    {new Date(item.starts_at).toLocaleString(locale)}
                  </time>{" "}
                  –{" "}
                  <time dateTime={item.ends_at}>
                    {new Date(item.ends_at).toLocaleString(locale)}
                  </time>
                </p>
              </article>
            ))
          )}
        </section>
        <p className="text-xs text-ui-muted">
          {t("status.updated", {
            time: new Date(status.generated_at).toLocaleString(locale),
          })}
        </p>
      </main>
    );
  },
  { authMode: "optional" },
);
