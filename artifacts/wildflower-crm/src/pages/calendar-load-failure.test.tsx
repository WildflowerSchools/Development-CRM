// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const failed = { data: undefined, isLoading: false, isError: true };
vi.mock("@workspace/api-client-react", async (original) => ({
  ...(await original<typeof import("@workspace/api-client-react")>()),
  useGetCurrentUser: () => ({ data: { id: "u1", role: "admin" } }),
  useListUsers: () => ({ data: [] }),
  useListCalendarEvents: () => failed,
  useListTripPlans: () => failed,
}));

import MeetingsPage from "./meetings";
import TripPlannerPage from "./trip-planner";

describe("when the calendar lists fail to load", () => {
  let root: Root;
  let container: HTMLDivElement;
  const show = (page: ReactElement) =>
    act(async () =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>{page}</QueryClientProvider>,
      ),
    );

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("says trips could not be loaded instead of listing none", async () => {
    await show(<TripPlannerPage />);
    expect(container.textContent).toContain("Trips could not be loaded");
    expect(container.textContent).not.toContain("No upcoming trips.");
  });

  it("shows unknown meeting counts instead of zero", async () => {
    await show(<MeetingsPage />);
    expect(container.textContent).toContain("Upcoming—");
    expect(container.textContent).toContain("missing notes—");
    expect(container.textContent).toContain("Meetings could not be loaded.");
  });
});
