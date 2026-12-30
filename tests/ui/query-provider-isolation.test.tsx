// The next person or organization in the same browser tab never sees rows read for the previous one.
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { QueryProvider } from "../../packages/ui/src/query-provider";

const readRows = jest.fn<Promise<string>, []>();
let frames: string[] = [];

function Rows() {
  const [typed, setTyped] = useState("");
  const { data } = useQuery({
    queryKey: ["portal-list", "shipments"],
    queryFn: readRows,
    staleTime: Infinity,
    placeholderData: (previous: string | undefined) => previous,
  });
  frames.push(data ?? "-");
  return (
    <>
      <p data-testid="rows">{data ?? "-"}</p>
      <button onClick={() => setTyped("kept")}>{typed || "Type"}</button>
    </>
  );
}

const page = (userId: string | null, organizationId: string | null, scopeKey?: string | null) => (
  <QueryProvider userId={userId} organizationId={organizationId} scopeKey={scopeKey}>
    <Rows />
  </QueryProvider>
);

async function openAsA() {
  readRows.mockResolvedValue("A rows");
  const view = render(page("user-a", "org-a"));
  await waitFor(() => expect(screen.getByTestId("rows").textContent).toBe("A rows"));
  act(() => screen.getByRole("button").click());
  readRows.mockResolvedValue("B rows");
  frames = [];
  return view;
}

beforeEach(() => readRows.mockReset());

test.each([
  ["another person signs in", "user-b", "org-a"],
  ["the same person now works in another organization", "user-a", "org-b"],
  ["the session ends", null, null],
])("starts with an empty cache when %s", async (_name, userId, organizationId) => {
  const { rerender } = await openAsA();
  rerender(page(userId, organizationId));
  await waitFor(() => expect(screen.getByTestId("rows").textContent).toBe("B rows"));
  expect(frames).not.toContain("A rows");
});

test.each([
  ["the same person and organization", "org-a"],
  ["the same person when the organization could not be read", null],
])("keeps the cache and the page for %s", async (_name, organizationId) => {
  const { rerender } = await openAsA();
  rerender(page("user-a", organizationId));
  await act(async () => {});
  expect(screen.getByTestId("rows").textContent).toBe("A rows");
  expect(screen.getByRole("button").textContent).toBe("kept");
  expect(readRows).toHaveBeenCalledTimes(1);
});

test("a failed read does not hide a later organization change", async () => {
  const { rerender } = await openAsA();
  rerender(page("user-a", null));
  rerender(page("user-a", "org-b"));
  await waitFor(() => expect(screen.getByTestId("rows").textContent).toBe("B rows"));
  expect(frames.at(-1)).toBe("B rows");
});

test("starts with an empty cache when the hierarchical scope key changes", async () => {
  readRows.mockResolvedValue("A rows");
  const view = render(
    <QueryProvider userId="user-a" organizationId="org-a" scopeKey="org-a:branch-a">
      <Rows />
    </QueryProvider>,
  );
  await waitFor(() => expect(screen.getByTestId("rows").textContent).toBe("A rows"));
  readRows.mockResolvedValue("B rows");
  view.rerender(
    <QueryProvider userId="user-a" organizationId="org-a" scopeKey="org-a:branch-b">
      <Rows />
    </QueryProvider>,
  );
  await waitFor(() => expect(screen.getByTestId("rows").textContent).toBe("B rows"));
});

test("same-organization hierarchy scopes do not share the QueryClient cache", async () => {
  readRows.mockResolvedValue("Branch A rows");
  const view = render(page("user-a", "org-a", "hierarchy:branch-a"));
  await waitFor(() => expect(screen.getByTestId("rows").textContent).toBe("Branch A rows"));
  readRows.mockResolvedValue("Branch B rows");
  frames = [];
  view.rerender(page("user-a", "org-a", "hierarchy:branch-b"));
  await waitFor(() => expect(screen.getByTestId("rows").textContent).toBe("Branch B rows"));
  expect(frames).not.toContain("Branch A rows");
});
