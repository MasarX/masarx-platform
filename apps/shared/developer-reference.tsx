"use client";

import { useState } from "react";

function gateway(raw?: string) {
  if (!raw?.trim()) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.href.includes("'")
  )
    return null;
  return url.href.replace(/\/+$/, "");
}

export function DeveloperReference({
  live,
  sandbox,
  t,
  fieldClass,
  codeClass,
}: {
  live?: string;
  sandbox?: string;
  t: (key: string) => string;
  fieldClass: string;
  codeClass: string;
}) {
  const [test, setTest] = useState(true);
  const [create, setCreate] = useState(true);
  const production = gateway(live);
  const preview = gateway(sandbox);
  const host = test ? (preview !== production ? preview : null) : production;
  const operation = create ? "POST" : "GET";
  const path = create ? "/api/v1/shipments" : "/api/v1/shipments/order_123";
  const key = test ? "$MASARX_SANDBOX_API_KEY" : "$MASARX_API_KEY";
  const command =
    `curl -X ${operation} '${host}${path}' -H "Authorization: Bearer ${key}"` +
    (create ? " --json @shipment.json" : "");
  return (
    <>
      <label>
        {t("environment")}
        <select
          className={fieldClass}
          value={test ? "sandbox" : "live"}
          onChange={(e) => setTest(e.target.value === "sandbox")}
          data-testid="developer-sandbox-toggle"
        >
          <option value="sandbox">{t("sandbox")}</option>
          <option value="live">{t("live")}</option>
        </select>
      </label>
      <label>
        {t("operation")}
        <select
          className={fieldClass}
          value={operation}
          onChange={(e) => setCreate(e.target.value === "POST")}
        >
          <option value="POST">{t("create")}</option>
          <option value="GET">{t("read")}</option>
        </select>
      </label>
      <div role="status">
        {host ? (
          <pre
            style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}
            className={codeClass}
            aria-label={t("curlLabel")}
          >
            <bdi>{command}</bdi>
          </pre>
        ) : (
          <p>
            {t(test ? "noSandbox" : "noLive")}{" "}
            <bdi>
              {operation} {path}
            </bdi>
          </p>
        )}
      </div>
      {create && <p>{t("body")}</p>}
    </>
  );
}
