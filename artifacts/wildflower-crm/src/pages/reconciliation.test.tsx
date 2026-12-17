// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let role = "team_member";
const group = {
  id: "g1", implicit: false, note: null, status: "money_no_gift", flags: [], bankDifference: 0,
  members: [{ sourceType: "bank_transaction", sourceId: "b1", amount: 250, occurredOn: "2098-05-02", label: "Deposit" }],
};

vi.mock("@workspace/api-client-react", () => ({
  useGetCurrentUser: () => ({ data: { role } }),
  useGetReconciliationMatchStatus: () => ({
    data: { statuses: { money_no_gift: { count: 3, bankTotal: 750 }, balanced: { count: 10, bankTotal: 5000 } }, totalGroups: 13 },
    isLoading: false,
  }),
  useListReconciliationMatchGaps: () => ({ data: { items: [group], total: 1, page: 1, limit: 50 }, isLoading: false }),
  useListReconciliationMatchQboTodo: () => ({
    data: { items: [{ id: "t1", group_id: "g1", kind: "enter", instructions: { memo: "Book the deposit" }, created_at: "2098-05-03", group }] },
    isLoading: false,
  }),
  getListReconciliationMatchQboTodoQueryKey: () => ["todos"],
  dismissReconciliationMatchQboTodo: vi.fn(),
}));

import ReconciliationPage from "./reconciliation";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  window.history.replaceState({}, "", "/");
});

async function render() {
  await act(async () => root.render(
    <QueryClientProvider client={new QueryClient()}><ReconciliationPage /></QueryClientProvider>,
  ));
}

describe("reconciliation status page", () => {
  it("shows counts per status and the groups behind one", async () => {
    await render();
    expect(host.textContent).toContain("13 match groups");
    expect(host.textContent).toContain("Money, no gift");
    const show = [...host.querySelectorAll("button")].find((b) => b.textContent === "Show" && !b.disabled)!;
    await act(async () => show.click());
    expect(host.textContent).toContain("Deposit");
  });

  it("lets only finance and admins close QuickBooks to-dos", async () => {
    window.history.replaceState({}, "", "/reconciliation?tab=qbo");
    role = "team_member";
    await render();
    expect(host.textContent).toContain("Book the deposit");
    expect(host.textContent).not.toContain("Entered in QuickBooks");
    await act(async () => root.unmount());
    root = createRoot(host);
    role = "finance";
    await render();
    expect(host.textContent).toContain("Entered in QuickBooks");
  });
});
