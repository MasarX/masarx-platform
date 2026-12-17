import type { loadDashboardWork } from "./dashboard-work";
import { focusRingClasses } from "./form-classes";
import { formatAppDateTime, formatReferenceValue } from "./resource-utils";

// Some synthetic and imported tracking numbers embed an internal id.
const embeddedUuid = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i;

const linkClasses = `inline-flex min-h-11 items-center underline ${focusRingClasses}`;

type Work = Awaited<ReturnType<typeof loadDashboardWork>>;

export function DashboardWorkList({
  work,
  label,
  home,
  locale,
}: {
  work: Work;
  label: (key: string) => string;
  home: string;
  locale?: string;
}) {
  const { list, unavailable } = work;
  return (
    <>
      {unavailable ? <p role="status">{label("unavailable")}</p> : null}
      {list ? (
        <section
          className="my-3 space-y-3 rounded-lg border border-ui-border p-4"
          aria-label={label(list.key)}
        >
          <h3 className="font-semibold">{label(list.key)}</h3>
          {list.items?.length === 0 ? <p>{label("empty")}</p> : null}
          <ul data-evidence-mask="record-id">
            {list.items?.map((item, index) => {
              const tracking = item.tracking_number ?? item.metadata?.tracking;
              const reference =
                typeof tracking === "string" && tracking.trim() && !embeddedUuid.test(tracking)
                  ? tracking
                  : formatReferenceValue(String(item.id ?? item.shipment_id ?? ""));
              const date =
                item.due_at ??
                item.promised_window_start_at ??
                item.sla_due_at ??
                item.collected_at ??
                item.created_at;
              const time = formatAppDateTime(date, locale, list.timeZone);
              return (
                <li
                  key={index}
                  className="flex flex-wrap items-center justify-between gap-2 border-b border-ui-border py-2"
                >
                  <bdi className="break-all">{reference}</bdi>
                  {typeof date === "string" && time ? (
                    <bdi>
                      <time dateTime={date}>{time}</time>
                    </bdi>
                  ) : null}
                </li>
              );
            })}
          </ul>
          <div className="flex flex-wrap gap-4">
            <a className={linkClasses} href={home}>
              {label("back")}
            </a>
            {list.previous ? (
              <a className={linkClasses} href={list.previous}>
                {label("previous")}
              </a>
            ) : null}
            {list.next ? (
              <a className={linkClasses} href={list.next}>
                {label("next")}
              </a>
            ) : null}
          </div>
        </section>
      ) : null}
    </>
  );
}
