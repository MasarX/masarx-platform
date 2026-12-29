import { act, render, screen } from "@testing-library/react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { ResourceDetailPanel } from "../../packages/ui/src/resource-detail-panel";

const pushMock = jest.fn();

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushMock }),
}));

const setMatchMedia = (matches: boolean) => {
  window.matchMedia = (query) =>
    ({
      matches,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) satisfies MediaQueryList;
};

beforeEach(() => {
  pushMock.mockClear();
});

test("resource detail panel renders in drawer on mobile", () => {
  setMatchMedia(false);
  render(
    <ResourceDetailPanel
      open
      title="Shipment detail"
      detailToggleHref="/resources/shipments?id=1&detail_open=0"
    >
      <div>Detail body</div>
    </ResourceDetailPanel>
  );

  expect(screen.getByText("Detail body")).toBeInTheDocument();
  expect(screen.getByRole("dialog")).toBeInTheDocument();
});

test("resource detail panel renders inline on desktop", () => {
  setMatchMedia(true);
  render(
    <ResourceDetailPanel
      open
      title="Shipment detail"
      detailToggleHref="/resources/shipments?id=1&detail_open=0"
    >
      <div>Detail body</div>
    </ResourceDetailPanel>
  );

  expect(screen.getByText("Detail body")).toBeInTheDocument();
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("hydrates SSR HTML on mobile without mismatch before switching to drawer", () => {
  const originalWindow = globalThis.window;
  const ssrHtml = renderToString(
    <ResourceDetailPanel
      open
      title="Shipment detail"
      detailToggleHref="/resources/shipments?id=1&detail_open=0"
    >
      <div>Detail body</div>
    </ResourceDetailPanel>
  );

  expect(originalWindow).toBeDefined();
  setMatchMedia(false);

  const container = document.createElement("div");
  container.innerHTML = ssrHtml;
  document.body.appendChild(container);

  const recoverableErrors: unknown[] = [];
  const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  let root: ReturnType<typeof hydrateRoot> | null = null;
  try {
    act(() => {
      root = hydrateRoot(
        container,
        <ResourceDetailPanel
          open
          title="Shipment detail"
          detailToggleHref="/resources/shipments?id=1&detail_open=0"
        >
          <div>Detail body</div>
        </ResourceDetailPanel>,
        {
          onRecoverableError: (error) => {
            recoverableErrors.push(error);
          },
        }
      );
    });

    expect(recoverableErrors).toEqual([]);
    const hydrationErrors = consoleErrorSpy.mock.calls.filter((args) =>
      args.some((arg) => /hydration|did not match/i.test(String(arg)))
    );
    expect(hydrationErrors).toEqual([]);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  } finally {
    act(() => {
      root?.unmount();
    });
    consoleErrorSpy.mockRestore();
    container.remove();
  }
});
