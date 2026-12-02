import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import type { Organization } from "@workspace/api-client-react";
import { buildColumns } from "./funding-entities";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

describe("organization list identity display", () => {
  it.each([
    { id: "admin", role: "admin", expected: "Private Foundation" },
    { id: "owner", role: "team_member", expected: "Private Foundation" },
    { id: "other", role: "finance", expected: "Anonymous" },
  ])("shows the correct name directly for $role", async ({ expected, ...viewer }) => {
    const org = { id: "org", name: "Private Foundation", anonymous: true, ownerUserId: "owner" } as Organization;
    const onOpen = vi.fn();
    const columns = buildColumns({
      viewer, onOpen, userNames: new Map(), regionNames: new Map(),
      isAdmin: viewer.role === "admin",
      inline: { editingId: null, draft: null, isEditing: () => false, patch: vi.fn(), save: vi.fn(), cancel: vi.fn(), saving: false },
      onStartEdit: vi.fn(), onArchive: vi.fn(), onUnarchive: vi.fn(),
    });
    const host = document.createElement("div");
    const root = createRoot(host);
    const name = columns.find((column) => column.key === "name")!;
    await act(async () => root.render(<>{name.cell(org)}</>));
    expect(host.textContent).toBe(expected);
    expect(host.querySelector("a")?.getAttribute("href")).toBe("/organizations/org");
    await act(async () => host.querySelector("a")!.click());
    expect(onOpen).toHaveBeenCalledWith(org);
    expect(host.querySelector('[role="alertdialog"]')).toBeNull();
    await act(async () => root.unmount());
  });
});
