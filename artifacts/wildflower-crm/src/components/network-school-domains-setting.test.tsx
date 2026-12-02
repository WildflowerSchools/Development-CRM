import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NetworkSchoolDomainsSetting } from "./network-school-domains-setting";

const state = vi.hoisted(() => ({
  data: { domains: ["school.example"], updatedAt: null },
  isLoading: false, isError: false,
  save: vi.fn(), invalidate: vi.fn(), set: vi.fn(), refetch: vi.fn(),
}));
vi.mock("@workspace/api-client-react", () => ({
  useGetNetworkSchoolEmailDomains: () => ({ data: state.data, isLoading: state.isLoading, isError: state.isError, refetch: state.refetch }),
  useUpdateNetworkSchoolEmailDomains: () => ({ mutateAsync: state.save, isPending: false }),
  getGetNetworkSchoolEmailDomainsQueryKey: () => ["/api/network-school-email-domains"],
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: state.invalidate, setQueryData: state.set }),
}));
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
beforeEach(() => {
  vi.clearAllMocks();
  state.isLoading = false; state.isError = false;
  state.data = { domains: ["school.example"], updatedAt: null };
  state.save.mockImplementation(async ({ data }) => { state.data = { ...data, updatedAt: null }; return state.data; });
});
const button = (host: HTMLElement, label: string) => [...host.querySelectorAll("button")].find(b => b.textContent === label)!;
async function edit(host: HTMLElement, value: string) {
  await act(async () => button(host, "Edit school domains").click());
  const input = host.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
describe("network school domains admin control", () => {
  it("views, adds and removes domains, persists an empty list, and refreshes affected caches", async () => {
    const host = document.createElement("div"), root = createRoot(host);
    await act(async () => root.render(<NetworkSchoolDomainsSetting />));
    expect(host.textContent).toContain("school.example");
    await edit(host, "school.example\n NEW.example \n");
    await act(async () => button(host, "Save school domains").click());
    expect(state.save).toHaveBeenCalledWith({ data: { domains: ["school.example", "NEW.example"] } });
    expect(state.set).toHaveBeenCalled();
    expect(state.invalidate).toHaveBeenCalled();
    expect(host.querySelector("textarea")).toBeNull();
    await edit(host, "");
    await act(async () => button(host, "Save school domains").click());
    expect(state.save).toHaveBeenLastCalledWith({ data: { domains: [] } });
    expect(host.textContent).toContain("None configured");
    await act(async () => root.unmount());
  });
  it("shows save errors without discarding the draft, and Cancel writes nothing", async () => {
    const host = document.createElement("div"), root = createRoot(host);
    await act(async () => root.render(<NetworkSchoolDomainsSetting />));
    await edit(host, "not a domain");
    state.save.mockRejectedValueOnce(new Error("Invalid"));
    await act(async () => button(host, "Save school domains").click());
    expect(host.querySelector("[role=alert]")?.textContent).toContain("Could not save");
    expect(host.querySelector("textarea")?.value).toBe("not a domain");
    await act(async () => button(host, "Cancel").click());
    expect(state.save).toHaveBeenCalledTimes(1);
    expect(host.querySelector("textarea")).toBeNull();
    await act(async () => root.unmount());
  });
  it("shows loading and read-error states without allowing an empty overwrite", async () => {
    const host = document.createElement("div"), root = createRoot(host);
    state.isLoading = true;
    await act(async () => root.render(<NetworkSchoolDomainsSetting />));
    expect(host.textContent).toContain("Loading");
    expect(button(host, "Edit school domains")).toBeUndefined();
    state.isLoading = false; state.isError = true;
    await act(async () => root.render(<NetworkSchoolDomainsSetting />));
    expect(host.querySelector("[role=alert]")?.textContent).toContain("Could not load");
    await act(async () => button(host, "Retry").click());
    expect(state.refetch).toHaveBeenCalled();
    expect(state.save).not.toHaveBeenCalled();
    await act(async () => root.unmount());
  });
});
