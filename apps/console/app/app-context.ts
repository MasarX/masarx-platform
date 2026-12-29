import path from "path";
import { cache, type ReactNode } from "react";
import {
  createAppViewContext,
  createConfigGuardedPage,
  type AppAuthMode,
  type DefaultPageProps,
  type AppContextWithConfig,
} from "../../shared/app-layout";
import { resolveAppBasePath } from "../../shared/app-base-path";
import { loadMessages } from "../i18n";

const appDir =
  path.basename(process.cwd()) === "console"
    ? process.cwd()
    : path.resolve(process.cwd(), "apps", "console");
const appBasePath = resolveAppBasePath(appDir);

const loadConsoleAppContextCached = cache(() =>
  createAppViewContext({
    appKey: "console",
    appBasePath,
    loadMessages,
  })
);

export async function getConsoleAppContext() {
  return loadConsoleAppContextCached();
}

export function withConsoleConfig<P = DefaultPageProps>(
  render: (context: AppContextWithConfig, props: P) => ReactNode | Promise<ReactNode>,
  options?: { authMode?: AppAuthMode; testIdPrefix?: string }
) {
  return createConfigGuardedPage<P>({
    loadContext: getConsoleAppContext,
    render,
    authMode: options?.authMode ?? "required",
    testIdPrefix: options?.testIdPrefix ?? "console",
  });
}
