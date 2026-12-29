"use client";

import * as React from "react";
import { createUiClient, type ResourceImportRun } from "@masarx/api";

const ADDRESS_KEY = "run";
const RUN_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const runStatus = (run: ResourceImportRun | null) =>
  String(run?.status ?? "")
    .trim()
    .toLowerCase();
export const isMoving = (status: string) =>
  status === "queued" || status === "processing";

/** The upload's id lives in the address, so a reload or a shared link comes back to the same upload. */
export function runInAddress(): string | null {
  const id =
    new URLSearchParams(window.location.search).get(ADDRESS_KEY)?.trim() ?? "";
  return RUN_ID.test(id) ? id : null;
}

export function putRunInAddress(id: string | null) {
  const query = new URLSearchParams(window.location.search);
  if (id) query.set(ADDRESS_KEY, id);
  else query.delete(ADDRESS_KEY);
  const text = query.toString();
  window.history.replaceState(
    window.history.state,
    "",
    `${window.location.pathname}${text ? `?${text}` : ""}${window.location.hash}`,
  );
}

/** Starting, following and stopping one upload. Start never runs twice: the server keys it to the run. */
export function useImportRun() {
  const ui = React.useMemo(() => createUiClient(), []);
  const [run, setRun] = React.useState<ResourceImportRun | null>(null);
  const [opening, setOpening] = React.useState(true);
  const [openError, setOpenError] = React.useState<unknown>(null);
  const [busy, setBusy] = React.useState<"start" | "cancel" | "refresh" | null>(
    null,
  );
  const [error, setError] = React.useState<{
    during: "start" | "cancel" | "refresh";
    error: unknown;
  } | null>(null);
  const [stale, setStale] = React.useState(false);
  const turn = React.useRef(0);
  const lock = React.useRef(false);
  const opened = React.useRef(false);
  const requestAbort = React.useRef<AbortController | null>(null);
  const id = run?.id ?? null;
  const status = runStatus(run);

  React.useEffect(() => {
    const controller = new AbortController();
    requestAbort.current = controller;
    return () => {
      controller.abort();
      turn.current += 1;
      if (requestAbort.current === controller) requestAbort.current = null;
    };
  }, []);

  const read = React.useCallback(
    async (runId: string) => {
      const next = await ui.resourceImports.getRun(
        { runId },
        { signal: requestAbort.current?.signal },
      );
      if (next?.id !== runId || !next.status)
        throw new Error("import run not confirmed");
      return next;
    },
    [ui],
  );

  const open = React.useCallback(async () => {
    const wanted = runInAddress();
    const mine = ++turn.current;
    try {
      const next = await (wanted ? read(wanted) : null);
      if (mine === turn.current) setRun(next);
    } catch (caught) {
      if (mine === turn.current) setOpenError(caught);
    } finally {
      if (mine === turn.current) setOpening(false);
    }
  }, [read]);

  React.useEffect(() => {
    const timer = window.setTimeout(() => {
      if (opened.current) return;
      opened.current = true;
      void open();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [open]);

  const act = React.useCallback(
    async (
      during: "start" | "cancel" | "refresh",
      work: () => Promise<ResourceImportRun>,
    ) => {
      if (lock.current) return false;
      lock.current = true;
      const mine = ++turn.current;
      setBusy(during);
      setError(null);
      try {
        const next = await work();
        if (mine !== turn.current) return false;
        setRun(next);
        setStale(false);
        return true;
      } catch (caught) {
        if (mine === turn.current) setError({ during, error: caught });
        return false;
      } finally {
        lock.current = false;
        if (mine === turn.current) setBusy(null);
      }
    },
    [],
  );

  const start = (runId: string, saveProfile?: Record<string, unknown>) =>
    act("start", async () => {
      try {
        const answer = await ui.resourceImports.start(
          {
            run_id: runId,
            ...(saveProfile ? { save_profile: saveProfile } : {}),
          },
          { signal: requestAbort.current?.signal },
        );
        if (answer.run?.id !== runId || !answer.run.status)
          throw new Error("import run not confirmed");
        return {
          ...answer.run,
          report: answer.report ?? answer.run.report ?? null,
        };
      } catch (caught) {
        // The answer can be lost after the upload started; ask before offering to start again.
        const known = await read(runId).catch(() => null);
        if (known && runStatus(known) !== "prepared") return known;
        throw caught;
      }
    });

  const cancel = (reason: string) =>
    act("cancel", async () => {
      const answer = await ui.resourceImports.cancel(
        {
          runId: id as string,
          reason,
        },
        { signal: requestAbort.current?.signal },
      );
      if (answer.run?.id !== id || !answer.run?.status)
        throw new Error("import run not confirmed");
      return answer.run;
    });

  const refresh = () => act("refresh", () => read(id as string));

  React.useEffect(() => {
    if (!id || busy || !isMoving(status)) return;
    let stopped = false;
    let timer = 0;
    let failures = 0;
    const next = (delay: number) => {
      timer = window.setTimeout(async () => {
        try {
          const current = await read(id);
          if (stopped) return;
          failures = 0;
          setStale(false);
          setRun(current);
          if (isMoving(runStatus(current))) next(2000);
        } catch {
          if (stopped) return;
          failures += 1;
          setStale(failures > 1);
          next(Math.min(2000 * 2 ** failures, 30000));
        }
      }, delay);
    };
    next(2000);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [busy, id, read, status]);

  const reopen = () => {
    setOpenError(null);
    setOpening(true);
    return open();
  };

  const forget = () => {
    // A new upload began before the address was read: do not reopen it as an old one.
    opened.current = true;
    turn.current += 1;
    lock.current = false;
    putRunInAddress(null);
    setRun(null);
    setOpenError(null);
    setOpening(false);
    setError(null);
    setBusy(null);
    setStale(false);
  };

  return {
    run,
    status,
    opening,
    openError,
    reopen,
    busy,
    error,
    stale,
    start,
    cancel,
    refresh,
    forget,
  };
}

export type ImportRunState = ReturnType<typeof useImportRun>;
