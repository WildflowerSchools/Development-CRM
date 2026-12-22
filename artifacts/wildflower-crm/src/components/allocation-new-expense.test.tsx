import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GiftAllocation } from "@workspace/api-client-react";

const updateGiftAllocation = vi.hoisted(() => vi.fn());

vi.mock("@workspace/api-client-react", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  // Some list hooks return an array and others a page with `data`.
  const list = () => ({ data: Object.assign([], { data: [] }), isLoading: false });
  const mutation = () => ({ mutateAsync: vi.fn(), isPending: false });
  return {
    ...actual,
    useListEntities: list,
    useListFiscalYears: list,
    useListFundableProjects: list,
    useListSchools: list,
    useListRegions: list,
    useCreateGiftAllocation: mutation,
    useDeleteGiftAllocation: mutation,
    useUpdateGiftAllocation: () => ({ mutateAsync: updateGiftAllocation }),
  };
});

import { GiftAllocationsEditor } from "./allocation-editors";

const allocation = (overrides: Partial<GiftAllocation>): GiftAllocation => ({
  id: "ga-1",
  subAmount: "100.00",
  regionalRestrictionType: "unrestricted",
  otherRestrictionType: "unrestricted",
  timeRestrictionType: "unrestricted",
  countsTowardGoal: true,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  ...overrides,
});

const byTestId = <T extends HTMLElement>(id: string) =>
  document.querySelector<T>(`[data-testid="${id}"]`)!;

function typeInto(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("new-expense amount on a gift's allocations", () => {
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    updateGiftAllocation.mockReset().mockResolvedValue({});
    const container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    document.body.innerHTML = "";
  });

  it("shows the total, blocks too much, and saves the amount", async () => {
    await act(async () =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <GiftAllocationsEditor
            giftId="gift-1"
            totalAmount="200.00"
            allocations={[
              allocation({ newExpenseAmount: "40.00" }),
              allocation({ id: "ga-2" }),
            ]}
          />
        </QueryClientProvider>,
      ),
    );
    expect(byTestId("text-gift-new-expense-total").textContent).toMatch(
      /\$40.* is for new expenses not in the current forecast \(not noted on 1 allocation\)\./,
    );

    await act(async () => byTestId("row-gift-alloc-ga-1").click());
    const input = document.querySelector<HTMLInputElement>("#ga-new-expense")!;
    const save = byTestId<HTMLButtonElement>("button-save-alloc");
    expect(input.value).toBe("40.00");

    await act(async () => typeInto(input, "101"));
    expect(save.disabled).toBe(true);
    expect(document.body.textContent).toContain(
      "This can't be more than the allocation's amount.",
    );

    await act(async () => typeInto(input, "60"));
    await act(async () => save.click());
    expect(updateGiftAllocation.mock.calls[0]![0].data.newExpenseAmount).toBe("60");
  });
});
