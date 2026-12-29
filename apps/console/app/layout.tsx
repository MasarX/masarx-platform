import path from "path";
import { fileURLToPath } from "url";
import type { Metadata } from "next";
import {
  createAppMetadata,
  createRootLayout,
} from "../../shared/app-layout";
import { DefaultAppFrame } from "../../shared/app-default-frame";
import { resolveAppBasePath } from "../../shared/app-base-path";
import { loadMessages } from "../i18n/index";
import { getConsoleAppContext } from "./app-context";
import "@masarx/ui/fonts";
import "./globals.css";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const appBasePath = resolveAppBasePath(appDir);

export async function generateMetadata(): Promise<Metadata> {
  return createAppMetadata({
    appKey: "console",
    appBasePath,
    loadMessages,
  });
}

const RootLayout = createRootLayout({
  appKey: "console",
  appBasePath,
  loadMessages,
  loadViewContext: getConsoleAppContext,
  testIdPrefix: "console",
  frame: DefaultAppFrame,
});

export default RootLayout;
