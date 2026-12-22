import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpportunityOrPledgeDetail } from "@workspace/api-client-react";

vi.mock("@/components/grant-letter-upload", () => ({
  FileUploadField: ({
    onUploaded,
  }: {
    onUploaded: (document: { url: string; filename: string }) => void;
  }) => (
    <button
      type="button"
      data-testid="upload-signed-pledge-test-document"
      onClick={() =>
        onUploaded({
          url: "private/pledges/signed-letter.pdf",
          filename: "signed-letter.pdf",
        })
      }
    >
      Upload signed agreement
    </button>
  ),
}));

vi.mock("@workspace/api-client-react", () => ({
  useListEntities: () => ({ data: [{ id: "fund_1", name: "Example Fund" }] }),
}));

import {
  SignedPledgeDialog,
  type SignedPledgeSubmission,
} from "./signed-pledge-dialog";

(globalThis as Record<string, unknown>)["IS_REACT_ACT_ENVIRONMENT"] = true;

let container: HTMLDivElement;
let root: Root;

const opportunity = {
  id: "opp_1",
  askAmount: "100.00",
  awardedAmount: null,
  disbursementModel: "fixed_commitment",
  allocations: [
    {
      id: "allocation_existing",
      subAmount: "100.00",
      entityId: "fund_1",
      notes: "Existing restricted coding",
      conditional: "unconditional",
      conditions: null,
      status: "draft",
    },
  ],
  expectedPayments: [
    {
      id: "payment_existing",
      expectedDate: "2027-01-15",
      amount: "100.00",
    },
  ],
} as unknown as OpportunityOrPledgeDetail;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
});

describe("SignedPledgeDialog", () => {
  it("won't submit an allocation that has no fund", async () => {
    await act(async () => {
      root.render(
        <SignedPledgeDialog
          opp={{
            ...opportunity,
            allocations: [{ ...opportunity.allocations![0]!, entityId: null }],
          }}
          open
          onOpenChange={vi.fn()}
          onSubmit={vi.fn()}
        />,
      );
    });
    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>(
          '[data-testid="upload-signed-pledge-test-document"]',
        )
        ?.click();
    });
    expect(
      document.body.querySelector<HTMLElement>('[data-testid="check-funds"]')?.dataset.ok,
    ).toBe("false");
    expect(
      document.body.querySelector<HTMLButtonElement>(
        '[data-testid="button-submit-signed-pledge"]',
      )?.disabled,
    ).toBe(true);
  });

  it("keeps submit disabled until the checklist passes and submits existing row ids", async () => {
    const onSubmit = vi.fn<(submission: SignedPledgeSubmission) => Promise<void>>(
      async () => undefined,
    );

    await act(async () => {
      root.render(
        <SignedPledgeDialog
          opp={opportunity}
          open
          onOpenChange={vi.fn()}
          onSubmit={onSubmit}
        />,
      );
    });

    const submit = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="button-submit-signed-pledge"]',
    );
    expect(submit?.disabled).toBe(true);
    expect(
      document.body.querySelector<HTMLElement>('[data-testid="check-doc"]')?.dataset
        .ok,
    ).toBe("false");

    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>(
          '[data-testid="upload-signed-pledge-test-document"]',
        )
        ?.click();
    });

    expect(submit?.disabled).toBe(false);
    await act(async () => submit?.click());

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        allocations: [
          expect.objectContaining({ id: "allocation_existing", amount: "100.00" }),
        ],
        payments: [
          expect.objectContaining({ id: "payment_existing", amount: "100.00" }),
        ],
      }),
    );
  });
});
