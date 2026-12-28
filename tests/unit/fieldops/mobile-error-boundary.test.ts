import {
  MobileErrorBoundary,
  resolveErrorBoundaryCopy,
} from "../../../apps/fieldops/src/mobile-error-boundary";
import { getStrings } from "../../../apps/fieldops/src/i18n";

describe("mobile error boundary", () => {
  test("renders children while not in error state", () => {
    const boundary = new MobileErrorBoundary({ children: "ok" });
    expect(boundary.render()).toBe("ok");
  });

  test("renders fallback UI when in error state", () => {
    const boundary = new MobileErrorBoundary({ children: "ok", fallback: "fallback" });
    boundary.state = { hasError: true };
    expect(boundary.render()).toBe("fallback");
  });

  test("renders a safe localized RTL alert fallback instead of null when no fallback prop is provided", () => {
    const boundary = new MobileErrorBoundary({ children: "ok", locale: "ar" });
    boundary.state = MobileErrorBoundary.getDerivedStateFromError(new Error("Request returned 503"));
    const rendered = boundary.render() as {
      props?: { role?: string; dir?: string; lang?: string; "data-testid"?: string };
    };
    expect(rendered).not.toBeNull();
    expect(rendered.props?.role).toBe("alert");
    expect(rendered.props?.dir).toBe("rtl");
    expect(rendered.props?.lang).toBe("ar");
    expect(rendered.props?.["data-testid"]).toBe("mobile-error-boundary-default");

    const arCopy = resolveErrorBoundaryCopy("server", "ar");
    expect(arCopy.title).toBe(getStrings("ar").errorBoundary.server.title);
    expect(arCopy.body).toBe(getStrings("ar").errorBoundary.server.body);
    expect(arCopy.tryAgain).toBe(getStrings("ar").errorBoundary.tryAgain);
  });

  test("resets caught error state automatically when resetKey changes", () => {
    const boundary = new MobileErrorBoundary({ children: "ok", resetKey: "tasks" });
    boundary.state = { hasError: true, category: "server" };
    const setState = jest.spyOn(boundary, "setState").mockImplementation(() => undefined);
    try {
      boundary.props = { children: "ok", resetKey: "route" };
      boundary.componentDidUpdate({ children: "ok", resetKey: "tasks" });
      expect(setState).toHaveBeenCalledWith({ hasError: false, category: "unknown" });
    } finally {
      setState.mockRestore();
    }
  });

  test("logs render errors with component stack context and notifies onError hook", () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const onError = jest.fn();
    const originalDev = globalThis.__DEV__;
    globalThis.__DEV__ = true;

    const boundary = new MobileErrorBoundary({ children: "ok", onError });
    const error = new Error("render-failed");
    boundary.componentDidCatch(error, { componentStack: "  in App", digest: null });

    expect(onError).toHaveBeenCalledWith(error, { componentStack: "  in App", digest: null }, "unknown");
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const payload = warnSpy.mock.calls[0]?.[1] as
      | {
          event: string;
          context: string;
          namespace: string;
          message: string;
          timestamp: string;
        }
        | undefined;
    expect(payload?.context).toBe("react_render_error");
    expect(payload?.namespace).toBe("fieldops:crash");
    expect(payload?.message).toContain("in App");

    globalThis.__DEV__ = originalDev;
    warnSpy.mockRestore();
  });
});
