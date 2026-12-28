import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { createUiClient } from "@masarx/api";
import { OwnerPicker } from "../../apps/portal/app/resources/shipments/new/_parts/owner-picker";

jest.mock("@masarx/api", () => ({
  ...jest.requireActual("@masarx/api"),
  createUiClient: jest.fn(),
}));

const clientFactory = createUiClient as unknown as jest.Mock;
const listResource = jest.fn();
const messages = {
  portal: {
    create: {
      choose: { failed: "Could not load choices.", none: "No choices." },
      retry: "Retry",
    },
  },
};

function show(queryClient: QueryClient) {
  return render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <QueryClientProvider client={queryClient}>
        <OwnerPicker
          resource="senders"
          id="sender"
          label="Sender"
          placeholder="Choose a sender"
          value={{ id: "", name: "" }}
          onChange={jest.fn()}
          testId="owner-picker"
        />
      </QueryClientProvider>
    </NextIntlClientProvider>,
  );
}

beforeEach(() => {
  listResource.mockResolvedValue({
    items: [{ id: "sender-1", name: "North shop" }],
    total: 1,
  });
  clientFactory.mockReturnValue({
    listResource,
  });
});

afterEach(() => {
  jest.clearAllMocks();
});

it("reuses a fresh search result when the picker remounts", async () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 60_000 } },
  });
  const first = show(queryClient);
  await waitFor(() => expect(listResource).toHaveBeenCalledTimes(1));

  first.unmount();
  show(queryClient);
  await waitFor(() => expect(listResource).toHaveBeenCalledTimes(1));

  expect(listResource).toHaveBeenCalledTimes(1);
});
