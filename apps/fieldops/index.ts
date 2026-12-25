import "./src/mobile-url-polyfill";

import { registerRootComponent } from "expo";
import * as React from "react";
import { LogBox, Platform } from "react-native";

import App from "./App";
import { MobileV2PreviewScreen } from "./src/mobile-v2-preview-screen";
import {
  MobileIosA11yHarness,
  isFieldOpsIosA11yHarnessEnabled,
} from "./src/mobile-ios-a11y-harness";

// The design gallery is a web-only audit tool, so drivers never download it.
const MobileV2PreviewGallery = React.lazy(async () => ({
  default: (await import("./src/mobile-v2-preview-gallery")).MobileV2PreviewGallery,
}));

if (Platform.OS !== "web") {
  LogBox.ignoreAllLogs(true);
}

// Web-only V2 design preview gate. Reachable via `?v2=preview` so the design
// system + shell can be audited live in browser without modifying the V1
// SignInScreen or any production surface. The optional `&gallery=1` flag
// switches to the screen gallery used by the design audit. Native builds
// always boot the V1 App entry; production web builds also boot V1 since
// this gate requires an explicit query parameter.
function hasWebQueryParam(name: string, value: string): boolean {
  if (Platform.OS !== "web") return false;
  if (typeof window === "undefined" || typeof window.location === "undefined") return false;
  try {
    return new URL(window.location.href).searchParams.get(name) === value;
  } catch {
    return false;
  }
}

function FieldOpsRoot(): React.ReactElement {
  if (isFieldOpsIosA11yHarnessEnabled()) {
    return React.createElement(MobileIosA11yHarness);
  }
  if (hasWebQueryParam("v2", "preview")) {
    if (hasWebQueryParam("gallery", "1")) {
      return React.createElement(React.Suspense, { fallback: null }, React.createElement(MobileV2PreviewGallery));
    }
    return React.createElement(MobileV2PreviewScreen);
  }
  return React.createElement(App);
}

registerRootComponent(FieldOpsRoot);
