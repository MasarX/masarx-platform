"use client";

// A server file that imports from the "@masarx/ui/client" barrel sends all of it to the browser on every page.
// Through this file it sends only these.
export {
  ErrorBoundary,
  ErrorReload,
  QueryProvider,
  ThemeProvider,
  ThemeToggle,
  ToastHost,
  UiNavigationProvider,
} from "@masarx/ui/client";
