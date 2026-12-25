import path from "path";
import { fileURLToPath } from "url";
import type { Metadata } from "next";
import {
  createAppMetadata,
  createRootLayout,
} from "../../shared/app-layout";
import { resolveAppBasePath } from "../../shared/app-base-path";
import { loadMessages } from "../i18n/index";
import "@masarx/ui/fonts";
import "./globals.css";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const appBasePath = resolveAppBasePath(appDir);

export async function generateMetadata(): Promise<Metadata> {
  return createAppMetadata({
    appKey: "portal",
    appBasePath,
    loadMessages,
  });
}

const RootLayout = createRootLayout({
  appKey: "portal",
  appBasePath,
  loadMessages,
  testIdPrefix: "portal",
  authMode: "optional",
});

export default RootLayout;
