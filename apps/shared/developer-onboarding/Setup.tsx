"use client";
import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import * as api from "./contract";
import { messages, type Copy } from "./messages";
import styles from "./setup.module.css";

type Props = {
  scope: api.Scope;
  actor: string;
  rpc: api.Rpc;
  locale: string;
  authorize?: (id: string) => Promise<string>;
  studio?: string;
  manage?: string;
};

export function DeveloperSetup(props: Props) {
  const { scope, actor, rpc, locale } = props;
  const t = messages(locale);
  const [page, setPage] = useState(0);
  const query = useQuery({
    queryKey: ["developer-setup", actor, scope, page],
    queryFn: () => api.loadSetup(rpc, scope, page),
    refetchOnWindowFocus: false,
    staleTime: 0,
    retry: false,
  });
  if (query.isError)
    return (
      <div role="alert">
        {(query.error as { code?: string }).code === "42501" ? t.denied : t.failed}{" "}
        <button onClick={() => void query.refetch()}>{t.retry}</button>
      </div>
    );
  if (query.isFetching || !query.data) return <p role="status">{t.loading}</p>;
  return (
    <div className={styles.setup} dir={locale.startsWith("ar") ? "rtl" : "ltr"}>
      <p>
        {t.scope} · {scope.p_client ? t.account : t.tenant} <bdi>{scope.p_client ?? scope.p_org}</bdi>
      </p>
      <Controls key={page} {...props} data={query.data} t={t} />
      {(page > 0 || query.data.more) && (
        <nav>
          <button disabled={!page} onClick={() => setPage(page - 1)}>
            {t.previous}
          </button>
          <button disabled={!query.data.more} onClick={() => setPage(page + 1)}>
            {t.next}
          </button>
        </nav>
      )}
    </div>
  );
}

function Controls(props: Props & { data: api.Setup; t: Copy }) {
  const { scope, rpc, actor, data, t, locale, authorize, studio, manage } = props;
  const [connection, setConnection] = useState(data.connections?.[0]?.id);
  const [id, setPlugin] = useState(data.plugins?.[0]?.id);
  const selected = data.connections?.find((row) => row.id === connection);
  const oauth = selected?.auth_type === "oauth2_authorization_code_pkce";
  const binding = useQuery({
    queryKey: ["developer-scopes", actor, scope, selected?.id],
    queryFn: () => api.approvedScopes(rpc, selected!.id),
    enabled: oauth,
    retry: false,
  });
  const action = useMutation({
    mutationFn: async ({ run }: { run: () => Promise<unknown>; success: string; error: string }) => run(),
    retry: false,
  });
  function picker(
    label: string,
    rows: { id: string; name: string }[],
    value: string,
    change: (id: string) => void,
  ) {
    return (
      <label>
        {label}
        <select
          value={value}
          onChange={(e) => {
            action.reset();
            change(e.target.value);
          }}
        >
          {rows.map((row) => (
            <option key={row.id} value={row.id} dir="auto">
              {row.name}
            </option>
          ))}
        </select>
      </label>
    );
  }
  function command(label: string, run: () => Promise<unknown>, success: string, error: string) {
    return <button onClick={() => action.mutate({ run, success, error })}>{label}</button>;
  }
  const requests = api.samples(scope, data.canTest ? id : undefined);
  const [language, setLanguage] = useState<keyof typeof requests>("cURL");
  const feedback = action.isError
    ? action.variables.error
    : action.isSuccess
      ? action.variables.success
      : null;
  return (
    <>
      <fieldset disabled={action.isPending} aria-busy={action.isPending}>
        {data.plugins && (
          <section>
            <h2>{t.plugins}</h2>
            {studio && data.canCreate && <a href={studio}>{t.studio}</a>}
            {id ? (
              <>
                {picker(t.plugin, data.plugins, id, setPlugin)}
                {data.canTest &&
                  command(t.sandbox, () => api.sandboxTest(rpc, scope, id), t.passed, t.sandboxError)}
              </>
            ) : (
              <p>{t.empty}</p>
            )}
          </section>
        )}
        {data.connections && (
          <section>
            <h2>{t.connections}</h2>
            {manage && <a href={manage}>{t.manage}</a>}
            {selected ? (
              <>
                {picker(t.connection, data.connections, selected.id, setConnection)}
                {oauth &&
                  (binding.isError ? (
                    <p role="alert">
                      {t.failed} <button onClick={() => void binding.refetch()}>{t.retry}</button>
                    </p>
                  ) : binding.isFetching ? (
                    <p role="status">{t.loading}</p>
                  ) : binding.data ? (
                    <>
                      <p>
                        {t.scopes} · <bdi>{binding.data.join(", ") || "—"}</bdi>
                      </p>
                      {authorize &&
                        command(
                          t.authorize,
                          async () => window.location.assign(await authorize(selected.id)),
                          "",
                          t.checkError,
                        )}
                    </>
                  ) : (
                    <p>{t.unavailable}</p>
                  ))}
                {command(t.test, () => api.checkCredentials(rpc, selected.id), t.checked, t.checkError)}
              </>
            ) : (
              <p>{t.empty}</p>
            )}
          </section>
        )}
        {data.events && (
          <section>
            <h2>{t.webhooks}</h2>
            {data.events.length ? (
              <form
                onChange={() => action.reset()}
                onSubmit={(e) => {
                  e.preventDefault();
                  const entry = new FormData(e.currentTarget);
                  const event = data.events![Number(entry.get("event"))]!;
                  action.mutate({
                    run: () => api.subscribe(rpc, scope, entry, event),
                    success: t.saved,
                    error: t.saveError,
                  });
                }}
              >
                {!scope.p_client && (
                  <label>
                    {t.client}
                    <input required name="client" dir="auto" />
                  </label>
                )}
                <label>
                  {t.name}
                  <input required name="name" dir="auto" />
                </label>
                <label>
                  {t.event}
                  <select name="event">
                    {data.events.map((event, i) => (
                      <option key={event.event_key + "/" + event.version} value={i}>
                        {locale.startsWith("ar") ? event.title_ar : event.title_en} · v{event.version}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  {t.url}
                  <input required name="url" type="url" pattern="https://[^?#]+" dir="auto" />
                </label>
                <button type="submit">{t.subscribe}</button>
              </form>
            ) : (
              <p>{t.empty}</p>
            )}
          </section>
        )}
        <section>
          <h2>{t.samples}</h2>
          <select
            aria-label={t.samples}
            value={language}
            onChange={(e) => {
              action.reset();
              setLanguage(e.target.value as keyof typeof requests);
            }}
          >
            {Object.keys(requests).map((kind) => (
              <option key={kind}>{kind}</option>
            ))}
          </select>
          {command(
            t.copy,
            async () => navigator.clipboard.writeText(requests[language]),
            t.copied,
            t.copyError,
          )}
          <pre dir="auto">
            <code>{requests[language]}</code>
          </pre>
        </section>
      </fieldset>
      {feedback && (
        <p role={action.isError ? "alert" : "status"}>
          {feedback} {typeof action.data === "string" && <bdi>{action.data}</bdi>}
        </p>
      )}
    </>
  );
}
