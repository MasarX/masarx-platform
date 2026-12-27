import * as React from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { createUiClient } from "@masarx/api";
import * as kit from "../../apps/portal/messages/areas/en/kit.json";
import * as kitAr from "../../apps/portal/messages/areas/ar/kit.json";
import * as contractsAr from "../../apps/portal/messages/areas/ar/contracts.json";
import * as contracts from "../../apps/portal/messages/areas/en/contracts.json";
import * as provider from "../../apps/portal/messages/areas/en/provider.json";
import { PortalContextProvider } from "../../apps/portal/app/_kit/portal-context";
import { ContractDetail } from "../../apps/portal/app/marketplace/contracts/_parts/contract-detail";
import { ProviderWork } from "../../apps/portal/app/marketplace/provider/_parts/provider-work";
import { SettlementList } from "../../apps/portal/app/marketplace/settlements/_parts/settlement-list";
import { PoolList } from "../../apps/portal/app/marketplace/private-pools/_parts/pool-list";
import { renderWithIntl } from "./test-utils";

jest.mock("@masarx/api", () => ({ ...jest.requireActual("@masarx/api"), createUiClient: jest.fn() }));
jest.mock("next/navigation", () => ({ useRouter: () => ({ refresh: jest.fn() }), useSearchParams: () => new URLSearchParams() }));

if (!globalThis.crypto.randomUUID) Object.defineProperty(globalThis.crypto, "randomUUID", { value: jest.requireActual("node:crypto").randomUUID });

const CONTRACT = "11111111-1111-4111-8111-111111111111";
const ALL = ["*"];
const client = {
  listResource: jest.fn(),
  listLookupValues: jest.fn(),
  settingValue: jest.fn(),
  marketplaceContractRoom: jest.fn(),
  marketplaceSettlementFinalize: jest.fn(),
  marketplaceSettlementReverse: jest.fn(),
  marketplaceWithdrawAward: jest.fn(),
  marketplaceTerminateContract: jest.fn(),
  marketplaceProposeContractChange: jest.fn(),
  marketplaceRespondContractChange: jest.fn(),
  marketplaceSettlementWorkspace: jest.fn(),
  marketplaceProviderWorkboard: jest.fn(),
  marketplaceRespondToAward: jest.fn(),
  marketplaceSubmitOffer: jest.fn(),
  marketplacePrivatePoolsWorkspace: jest.fn(),
  marketplaceOrganizationNames: jest.fn(),
  marketplaceOpenDispute: jest.fn(),
  marketplaceRequestWorkspace: jest.fn(),
  marketplacePrivatePoolUpsert: jest.fn(),
};

const show = (page: React.ReactElement, capabilities = ALL, organization = { id: "me", name: "Najd" }) =>
  renderWithIntl(
    <PortalContextProvider value={{ basePath: "", userId: "user-1", timeZone: "Asia/Riyadh", organization, scopeType: "tenant", scopeId: null, capabilities }}>{page}</PortalContextProvider>,
    { messages: { portal: { kit, contracts, provider } } }
  );

const room = (work: object, disputes: object[] = []) => ({
  ok: true,
  contract: { id: CONTRACT, status: "completed", requester_organization_id: "me", supplier_organization_id: "them", settlement_mode_key: "auto_recorded_internal", terms: {} },
  request: { id: "r1", title: "Night route" },
  award: {},
  offer: { pricing: { amount: 900, currency: "SAR" } },
  work_packages: [{ id: "w1", summary: { title: "Night route" }, ...work }],
  disputes,
  settlements: [],
  finance_events: [
    { id: "e1", organization_id: "me", amount: 900, currency: "SAR", event_type: "marketplace_payable_recorded" },
    { id: "e2", organization_id: "them", amount: 900, currency: "SAR", event_type: "marketplace_receivable_recorded" },
  ],
});

beforeEach(() => {
  jest.clearAllMocks();
  window.history.replaceState(null, "", "/");
  (createUiClient as jest.Mock).mockReturnValue(client);
  client.listResource.mockResolvedValue({ items: [], total: 0 });
  client.listLookupValues.mockResolvedValue([]);
  client.settingValue.mockResolvedValue({ iso_code: "SAR" });
  client.marketplaceOrganizationNames.mockResolvedValue({ them: "Najd Couriers" });
  client.marketplacePrivatePoolsWorkspace.mockResolvedValue({ ok: true, private_pools: [] });
});

test("a payment is approved only after a confirmation, and a refusal says what to do", async () => {
  client.marketplaceContractRoom.mockResolvedValue(room({ status: "completed" }));
  client.marketplaceSettlementFinalize.mockResolvedValue({ ok: false, error: { code: "open_dispute_exists" } });
  show(<ContractDetail contractId={CONTRACT} />);
  fireEvent.click(await screen.findByTestId("portal-marketplace-contract-room-finalize-w1"));
  expect(client.marketplaceSettlementFinalize).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId("portal-marketplace-contract-room-finalize-submit"));
  expect(await screen.findByText(contracts.errors.open_dispute_exists)).toBeVisible();
  expect(client.marketplaceSettlementFinalize).toHaveBeenCalledWith(expect.objectContaining({ contractId: CONTRACT, workPackageId: "w1" }));

  client.marketplaceSettlementFinalize.mockResolvedValue({ ok: true });
  fireEvent.click(screen.getByTestId("portal-marketplace-contract-room-finalize-submit"));
  expect(await screen.findByText(contracts.approve.done)).toBeVisible();
});

test("an open dispute or a missing permission leaves no approve button", async () => {
  client.marketplaceContractRoom.mockResolvedValue(room({ status: "completed" }, [{ id: "d1", status: "open" }]));
  const view = show(<ContractDetail contractId={CONTRACT} />);
  expect(await screen.findByText(contracts.work.blocked)).toBeVisible();
  expect(screen.queryByTestId("portal-marketplace-contract-room-finalize-w1")).toBeNull();
  view.unmount();
  client.marketplaceContractRoom.mockResolvedValue(room({ status: "completed" }));
  show(<ContractDetail contractId={CONTRACT} />, ["marketplace_contracts.read"]);
  expect(await screen.findByTestId("portal-marketplace-contract-room-ready")).toBeVisible();
  expect(screen.queryByTestId("portal-marketplace-contract-room-finalize-w1")).toBeNull();
});

test("the customer is told who can give a settled payment back; the partner does it with a reason", async () => {
  client.marketplaceContractRoom.mockResolvedValue(room({ status: "settled" }));
  const customer = show(<ContractDetail contractId={CONTRACT} />);
  expect(await screen.findByText(/can give this payment back/)).toBeVisible();
  expect(screen.queryByTestId("portal-marketplace-contract-room-reverse-w1")).toBeNull();
  customer.unmount();
  client.marketplaceSettlementReverse.mockResolvedValue({ ok: false, error: { code: "settlement_entries_missing" } });
  show(<ContractDetail contractId={CONTRACT} />, ALL, { id: "them", name: "Najd Couriers" });
  fireEvent.click(await screen.findByTestId("portal-marketplace-contract-room-reverse-w1"));
  fireEvent.change(screen.getByLabelText(contracts.reverse.reason), { target: { value: "Billed twice" } });
  fireEvent.click(screen.getByTestId("portal-marketplace-contract-room-reverse-submit"));
  expect(await screen.findByText(contracts.errors.settlement_entries_missing)).toBeVisible();
  expect(client.marketplaceSettlementReverse).toHaveBeenCalledWith(expect.objectContaining({ workPackageId: "w1", reason: "Billed twice" }));
});

const DETAIL = "portal-marketplace-contract-room";
const running = (contract: object = {}, disputes: object[] = []) => {
  const data = room({ status: "ready" }, disputes);
  return { ...data, contract: { ...data.contract, award_id: "a1", status: "active", ...contract } };
};
const pending = (by: string) => ({ pending_change: { id: "ch1", amount: 950, reason: "Two more stops", proposed_by_organization_id: by } });

test("a change asks for a real difference and a reason, and sends only what changed", async () => {
  client.marketplaceContractRoom.mockResolvedValue(running());
  client.marketplaceProposeContractChange.mockResolvedValue({ ok: true });
  show(<ContractDetail contractId={CONTRACT} />);
  fireEvent.click(await screen.findByTestId(`${DETAIL}-change-open`));
  fireEvent.change(screen.getByLabelText(contracts.change.reason), { target: { value: "Two more stops" } });
  const submit = screen.getByTestId(`${DETAIL}-change-dialog-submit`);
  fireEvent.click(submit);
  expect(await screen.findByText(contracts.errors.change_empty)).toBeVisible();
  fireEvent.change(screen.getByLabelText("Price in SAR"), { target: { value: "٩٥٠" } });
  fireEvent.click(submit);
  expect(await screen.findByText(contracts.change.done)).toBeVisible();
  expect(client.marketplaceProposeContractChange).toHaveBeenCalledTimes(1);
  expect(client.marketplaceProposeContractChange).toHaveBeenCalledWith({ contractId: CONTRACT, amount: 950, notes: null, reason: "Two more stops" });
});

test("only the other company answers a change, after it has seen the new price", async () => {
  client.marketplaceContractRoom.mockResolvedValue(running(pending("them")));
  client.marketplaceRespondContractChange.mockResolvedValue({ ok: false, error: { code: "change_not_pending" } });
  const other = show(<ContractDetail contractId={CONTRACT} />);
  fireEvent.click(await screen.findByTestId(`${DETAIL}-change-approve`));
  expect(client.marketplaceRespondContractChange).not.toHaveBeenCalled();
  expect(screen.getByTestId(`${DETAIL}-answer`)).toHaveTextContent(/950/);
  fireEvent.click(screen.getByTestId(`${DETAIL}-answer-submit`));
  expect(await screen.findByText(contracts.errors.change_not_pending)).toBeVisible();
  expect(client.marketplaceRespondContractChange).toHaveBeenCalledWith({ contractId: CONTRACT, changeId: "ch1", decision: "approve" });
  expect(screen.queryByTestId(`${DETAIL}-change-withdraw`)).toBeNull();
  other.unmount();
  client.marketplaceContractRoom.mockResolvedValue(running(pending("me")));
  show(<ContractDetail contractId={CONTRACT} />);
  expect(await screen.findByTestId(`${DETAIL}-change-withdraw`)).toBeVisible();
  expect(screen.queryByTestId(`${DETAIL}-change-approve`)).toBeNull();
  expect(screen.queryByTestId(`${DETAIL}-change-open`)).toBeNull();
});

test("a contract ends with a reason, but not while a dispute is open or for a reader", async () => {
  client.marketplaceContractRoom.mockResolvedValue(running());
  client.marketplaceTerminateContract.mockResolvedValue({ ok: true });
  const view = show(<ContractDetail contractId={CONTRACT} />);
  fireEvent.click(await screen.findByTestId(`${DETAIL}-end-open`));
  fireEvent.change(screen.getByLabelText(contracts.change.reason), { target: { value: "No vans left" } });
  fireEvent.click(screen.getByTestId(`${DETAIL}-end-submit`));
  expect(await screen.findByText(contracts.end.done)).toBeVisible();
  expect(client.marketplaceTerminateContract).toHaveBeenCalledWith(expect.objectContaining({ contractId: CONTRACT, reason: "No vans left" }));
  view.unmount();
  client.marketplaceContractRoom.mockResolvedValue(running({}, [{ id: "d1", status: "open" }]));
  const disputed = show(<ContractDetail contractId={CONTRACT} />);
  expect(await screen.findByText(contracts.end.disputed)).toBeVisible();
  expect(screen.queryByTestId(`${DETAIL}-end-open`)).toBeNull();
  disputed.unmount();
  client.marketplaceContractRoom.mockResolvedValue(running());
  show(<ContractDetail contractId={CONTRACT} />, ["marketplace_contracts.read"]);
  expect(await screen.findByTestId(`${DETAIL}-ready`)).toBeVisible();
  expect(screen.queryByTestId(`${DETAIL}-end-open`)).toBeNull();
  expect(screen.queryByTestId(`${DETAIL}-change-open`)).toBeNull();
});

test("only the customer takes back an award that has no answer yet", async () => {
  client.marketplaceContractRoom.mockResolvedValue(running({ status: "pending_acceptance" }));
  client.marketplaceWithdrawAward.mockResolvedValue({ ok: false, error: { code: "award_not_pending" } });
  const customer = show(<ContractDetail contractId={CONTRACT} />);
  fireEvent.click(await screen.findByTestId(`${DETAIL}-withdraw-open`));
  fireEvent.change(screen.getByLabelText(contracts.change.reason), { target: { value: "Plans changed" } });
  fireEvent.click(screen.getByTestId(`${DETAIL}-withdraw-submit`));
  expect(await screen.findByText(contracts.errors.award_not_pending)).toBeVisible();
  expect(client.marketplaceWithdrawAward).toHaveBeenCalledWith({ awardId: "a1", reason: "Plans changed" });
  customer.unmount();
  show(<ContractDetail contractId={CONTRACT} />, ALL, { id: "them", name: "Najd Couriers" });
  expect(await screen.findByText(contracts.waitingForYou)).toBeVisible();
  expect(screen.queryByTestId(`${DETAIL}-withdraw-open`)).toBeNull();
});

test("a waiting change and an ended contract read in Arabic", async () => {
  const arabic = (value: object) => {
    client.marketplaceContractRoom.mockResolvedValue(value);
    return renderWithIntl(
      <PortalContextProvider value={{ basePath: "", userId: "user-1", timeZone: "Asia/Riyadh", organization: { id: "me", name: "Najd" }, scopeType: "tenant", scopeId: null, capabilities: ALL }}><ContractDetail contractId={CONTRACT} /></PortalContextProvider>,
      { locale: "ar", messages: { portal: { kit: kitAr, contracts: contractsAr } } }
    );
  };
  const waiting = arabic(running(pending("them")));
  expect(await screen.findByRole("button", { name: contractsAr.change.approve })).toBeVisible();
  expect(screen.getByRole("button", { name: contractsAr.end.open })).toBeVisible();
  waiting.unmount();
  arabic(running({ status: "terminated", metadata: { termination: { by_organization_id: "them", reason: "لا توجد مركبات" } } }));
  expect(await screen.findByText("لا توجد مركبات")).toBeVisible();
  expect(screen.getByText(contractsAr.status.terminated)).toBeVisible();
});

test("a missing contract, a failed read and no access are three different states", async () => {
  client.marketplaceContractRoom.mockResolvedValue({ ok: false, error: { code: "contract_not_found" } });
  const missing = show(<ContractDetail contractId={CONTRACT} />);
  expect(await screen.findByText(contracts.notFound)).toBeVisible();
  missing.unmount();
  client.marketplaceContractRoom.mockRejectedValue(new Error("down"));
  const failed = show(<ContractDetail contractId={CONTRACT} />);
  expect(await screen.findByText(contracts.loadFailed, undefined, { timeout: 5000 })).toBeVisible();
  expect(screen.getByRole("button", { name: contracts.retry })).toBeVisible();
  failed.unmount();
  show(<ContractDetail contractId={CONTRACT} />, []);
  expect(screen.getByText(contracts.noAccess)).toBeVisible();
}, 15000);

const board = {
  ok: true,
  participant_profile: { id: "p1", status: "approved", compliance_state: "approved" },
  visible_requests: [
    { id: "r1", title: "Night route", status: "awarded" },
    { id: "r2", title: "Cold chain", status: "published", release_state: "private_pool" },
  ],
  offers: [{ id: "o1", request_id: "r1", status: "submitted", pricing: { amount: 980, currency: "SAR" } }],
  awards: [
    { id: "a1", request_id: "r1", offer_id: "o1", status: "pending_acceptance" },
    { id: "a2", request_id: "r1", offer_id: "o1", status: "materialized" },
  ],
};

test("only an award that waits for an answer can be answered", async () => {
  client.marketplaceProviderWorkboard.mockResolvedValue(board);
  client.marketplaceRespondToAward.mockResolvedValue({ ok: true });
  show(<ProviderWork />);
  const decline = await screen.findByTestId("portal-marketplace-provider-workboard-award-reject-a1");
  expect(screen.queryByTestId("portal-marketplace-provider-workboard-award-a2")).toBeNull();
  fireEvent.click(decline);
  expect(screen.getByText(provider.award.declineText)).toBeVisible();
  expect(client.marketplaceRespondToAward).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId("portal-marketplace-provider-workboard-award-dialog-submit"));
  await waitFor(() => expect(client.marketplaceRespondToAward).toHaveBeenCalledWith(expect.objectContaining({ awardId: "a1", decision: "rejected" })));
});

test("accepting names the award and the price on screen, and a newer price is not accepted", async () => {
  client.marketplaceProviderWorkboard.mockResolvedValue({
    ...board,
    offers: board.offers.map((offer) => ({ ...offer, updated_at: "v3" })),
    awards: board.awards.map((award) => ({ ...award, award_version: 2 })),
  });
  client.marketplaceRespondToAward.mockResolvedValue({ ok: false, error: { code: "award_changed" } });
  show(<ProviderWork />);
  fireEvent.click(await screen.findByTestId("portal-marketplace-provider-workboard-award-accept-a1"));
  fireEvent.click(screen.getByTestId("portal-marketplace-provider-workboard-award-dialog-submit"));
  expect(await screen.findByText(contracts.errors.award_changed)).toBeVisible();
  expect(client.marketplaceRespondToAward).toHaveBeenCalledWith(
    expect.objectContaining({ awardId: "a1", decision: "accepted", expected: { awardVersion: 2, offerUpdatedAt: "v3" } })
  );
});

test("an offer keeps what was typed when the price is wrong, then sends price, currency and terms", async () => {
  client.marketplaceProviderWorkboard.mockResolvedValue(board);
  client.marketplaceSubmitOffer.mockResolvedValue({ ok: true });
  show(<ProviderWork />);
  fireEvent.click(await screen.findByTestId("portal-marketplace-provider-workboard-offer-r2"));
  const price = await screen.findByLabelText(provider.offer.price);
  fireEvent.change(price, { target: { value: "0" } });
  fireEvent.change(screen.getByLabelText(/^Message/), { target: { value: "Two vans" } });
  fireEvent.click(screen.getByTestId("portal-marketplace-provider-workboard-offer-dialog-submit"));
  expect(await screen.findByText(provider.offer.badPrice)).toBeVisible();
  expect(screen.getByLabelText(/^Message/)).toHaveValue("Two vans");
  fireEvent.change(price, { target: { value: "1,200" } });
  fireEvent.click(screen.getByTestId("portal-marketplace-provider-workboard-offer-dialog-submit"));
  await waitFor(() =>
    expect(client.marketplaceSubmitOffer).toHaveBeenCalledWith(expect.objectContaining({ requestId: "r2", message: "Two vans", pricing: { amount: 1200, currency: "SAR" } }))
  );
});

test.each([
  ["the organization's setting", { iso_code: "AED" }, {}, "AED"],
  ["the request before the organization", { iso_code: "AED" }, { currency: "KWD" }, "KWD"],
  ["nothing when neither has one", null, {}, ""],
])("an offer's currency starts from %s", async (_name, setting, details, expected) => {
  client.settingValue.mockResolvedValue(setting);
  client.listLookupValues.mockImplementation(async (category: string) => (category === "currency" ? ["AED", "KWD", "SAR"].map((value) => ({ value, label: value })) : []));
  client.marketplaceProviderWorkboard.mockResolvedValue({ ...board, visible_requests: [{ ...board.visible_requests[1], request_details: details }], awards: [] });
  show(<ProviderWork />);
  fireEvent.click(await screen.findByTestId("portal-marketplace-provider-workboard-offer-r2"));
  expect(await screen.findByLabelText(provider.offer.currency)).toHaveValue(expected);
  expect(client.settingValue).toHaveBeenCalledWith("tenant_currency");
  if (expected) return;
  fireEvent.change(screen.getByLabelText(provider.offer.price), { target: { value: "10" } });
  fireEvent.submit(screen.getByLabelText(provider.offer.price).closest("form")!);
  expect(await screen.findByText(provider.offer.badCurrency)).toBeVisible();
  expect(client.marketplaceSubmitOffer).not.toHaveBeenCalled();
});

test("an offer can still be written when the currency setting may not be read", async () => {
  client.settingValue.mockRejectedValue(new Error("denied"));
  client.marketplaceProviderWorkboard.mockResolvedValue(board);
  show(<ProviderWork />);
  fireEvent.click(await screen.findByTestId("portal-marketplace-provider-workboard-offer-r2"));
  expect(await screen.findByLabelText(provider.offer.currency)).toHaveValue("");
});

test("a company that is not a partner is told so", async () => {
  client.marketplaceProviderWorkboard.mockResolvedValue({ ok: true, participant_profile: null });
  show(<ProviderWork />);
  expect(await screen.findByTestId("portal-marketplace-provider-workboard-not-partner")).toBeVisible();
});

test("settlements show the recorded amount with its currency", async () => {
  client.listResource.mockImplementation(async (resource: string) =>
    resource === "marketplace_settlement_batches"
      ? { items: [{ id: "b1", kind: "billing", status: "posted", organization_id: "me", metadata: { direction: "debit", marketplace_contract_id: CONTRACT, marketplace_work_package_id: "w1" } }], total: 1 }
      : { items: [], total: 0 }
  );
  client.marketplaceSettlementWorkspace.mockResolvedValue({ ok: true, finance_events: [{ organization_id: "me", direction: "debit", amount: 900, currency: "SAR", metadata: { marketplace_work_package_id: "w1" } }] });
  show(<SettlementList />);
  expect(await screen.findByText(/SAR\s900/)).toBeVisible();
});

// Who may see which invitee is decided by the server: supabase/tests/pgtap/0zz_marketplace_partner_access_v1.sql.
test("removing a partner keeps what someone else saved to the list meanwhile", async () => {
  const row = { request_id: "r1", request_title: "Night route", status: "published", requester_organization_id: "me" };
  client.marketplacePrivatePoolsWorkspace.mockResolvedValue({
    ok: true,
    private_pools: [{ ...row, supplier_organization_id: "them", supplier_organization_name: "Najd Couriers" }],
  });
  client.marketplaceRequestWorkspace
    .mockResolvedValueOnce({ ok: true, request: { id: "r1", private_pool: ["them"], updated_at: "t1" } })
    .mockResolvedValueOnce({ ok: true, request: { id: "r1", private_pool: ["them", "new"], updated_at: "t2" } });
  client.marketplacePrivatePoolUpsert
    .mockResolvedValueOnce({ ok: false, error: { code: "request_changed" } })
    .mockResolvedValueOnce({ ok: true });
  show(<PoolList />);
  fireEvent.click(await screen.findByRole("button", { name: "Najd Couriers" }));
  fireEvent.click(await screen.findByRole("button", { name: contracts.pools.remove }));
  fireEvent.click(screen.getByTestId("portal-marketplace-private-pools-remove-submit"));
  await waitFor(() => expect(client.marketplacePrivatePoolUpsert).toHaveBeenCalledTimes(2));
  expect(client.marketplacePrivatePoolUpsert).toHaveBeenLastCalledWith(expect.objectContaining({ privatePool: ["new"], expectedUpdatedAt: "t2" }));
});

test("sending a dispute again after a lost answer uses the same key", async () => {
  client.marketplaceContractRoom.mockResolvedValue(room({ status: "executing" }));
  client.marketplaceOpenDispute.mockRejectedValueOnce(new Error("connection lost")).mockResolvedValueOnce({ ok: true });
  show(<ContractDetail contractId={CONTRACT} />);
  fireEvent.click(await screen.findByTestId("portal-marketplace-contract-room-dispute-open"));
  fireEvent.change(screen.getByLabelText(contracts.dispute.titleLabel), { target: { value: "Late" } });
  fireEvent.click(screen.getByTestId("portal-marketplace-contract-room-dispute-submit"));
  expect(await screen.findByText(contracts.errors.save)).toBeVisible();
  fireEvent.click(screen.getByTestId("portal-marketplace-contract-room-dispute-submit"));
  expect(await screen.findByText(contracts.dispute.done)).toBeVisible();
  const [first, second] = client.marketplaceOpenDispute.mock.calls.map(([sent]) => sent.idempotencyKey);
  expect(first).toBeTruthy();
  expect(second).toBe(first);
});
