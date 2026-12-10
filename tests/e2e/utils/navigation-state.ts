import { type Page } from "@playwright/test";
import { buildNavigationStorageKey } from "../../../packages/ui/src/navigation-preferences";
import { findSupabaseSessionIdentity } from "./auth-session";

type NavigationStateSnapshot = {
  key: string;
  value: unknown;
};

type SectionPersistedParams = {
  page: Page;
  appKey: string;
  email: string;
  collapseKey: string;
  timeoutMs?: number;
};

type SectionPersistedCheck = (arg: { storageKey: string; collapseKey: string }) => boolean;

// Waits until the expected signed-in user's own stored navigation state satisfies the in-page check.
async function waitForSectionStatePersisted(
  params: SectionPersistedParams,
  check: SectionPersistedCheck,
) {
  const { page, appKey, email, collapseKey, timeoutMs = 10_000 } = params;
  const identity = findSupabaseSessionIdentity(await page.context().cookies(), email);
  if (!identity?.userId) {
    throw new Error("Expected authenticated navigation preference user is missing.");
  }
  const storageKey = buildNavigationStorageKey(appKey, identity.userId);
  await page.waitForFunction(check, { storageKey, collapseKey }, { timeout: timeoutMs });
}

/** A section that starts collapsed (Section `defaultOpen={false}`) and the user opened. */
export async function waitForExpandedSectionPersisted(params: SectionPersistedParams) {
  await waitForSectionStatePersisted(
    params,
    ({ storageKey: storageKeyArg, collapseKey: collapseKeyArg }) => {
      const raw = window.localStorage.getItem(storageKeyArg);
      if (!raw) return false;
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== "object") return false;
        const expandedSections = (parsed as Record<string, unknown>).expandedSections;
        return Array.isArray(expandedSections) && expandedSections.includes(collapseKeyArg);
      } catch {
        return false;
      }
    },
  );
}

export async function waitForCollapsedSectionPersisted(params: SectionPersistedParams) {
  await waitForSectionStatePersisted(
    params,
    ({ storageKey: storageKeyArg, collapseKey: collapseKeyArg }) => {
      const raw = window.localStorage.getItem(storageKeyArg);
      if (!raw) return false;
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== "object") return false;
        const value = parsed as Record<string, unknown>;
        const collapsedSections = value.collapsedSections;
        return (
          Array.isArray(collapsedSections) &&
          collapsedSections.includes(collapseKeyArg)
        );
      } catch {
        return false;
      }
    },
  );
}

export async function readNavigationStateSnapshots(params: {
  page: Page;
  appKey: string;
}): Promise<NavigationStateSnapshot[]> {
  const { page, appKey } = params;
  const prefix = `masarx:navigation:v2:${appKey}:`;
  return page.evaluate(({ prefix: prefixArg }) => {
    const keys = Object.keys(window.localStorage).filter((key) =>
      key.startsWith(prefixArg)
    );
    return keys
      .map((key) => {
        const raw = window.localStorage.getItem(key);
        if (!raw) return null;
        try {
          return { key, value: JSON.parse(raw) } as NavigationStateSnapshot;
        } catch {
          return { key, value: raw } as NavigationStateSnapshot;
        }
      })
      .filter((entry): entry is NavigationStateSnapshot => Boolean(entry));
  }, { prefix });
}
