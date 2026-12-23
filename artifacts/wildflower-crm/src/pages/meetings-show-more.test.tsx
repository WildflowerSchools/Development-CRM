// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";

type Params = { limit: number; order: string };
const requested: Params[] = [];
const meeting = (i: number) => ({
  id: `m${i}`,
  gcalEventId: `g${i}`,
  calendarUserId: "u1",
  summary: `Meeting ${i}`,
  startAt: "2027-01-05T15:00:00.000Z",
  endAt: "2027-01-05T16:00:00.000Z",
  status: "confirmed",
  attendeeEmails: [],
  meetingAttendees: [],
});

vi.mock("@workspace/api-client-react", async (original) => ({
  ...(await original<typeof import("@workspace/api-client-react")>()),
  useGetCurrentUser: () => ({ data: { id: "u1", role: "admin" } }),
  useListUsers: () => ({ data: [] }),
  useListCalendarEvents: (params: Params) => {
    if (params.order === "asc") requested.push(params);
    const available = params.order === "asc" ? 60 : 0;
    const data = Array.from({ length: Math.min(params.limit, available) }, (_, i) => meeting(i));
    return {
      data: {
        data,
        pagination: {
          page: 1,
          limit: params.limit,
          total: data.length,
          totalIsMinimum: available > params.limit,
        },
      },
      isLoading: false,
      isError: false,
      isFetching: false,
    };
  },
}));

import MeetingsPage from "./meetings";

it("loads the nearest 50 upcoming meetings, then more on request", async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <MeetingsPage />
      </QueryClientProvider>,
    ),
  );
  expect(container.textContent).toContain("Upcoming50+");
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find((b) => b.textContent === label);
  await act(async () => {
    button("Future meetings")!.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, button: 0 }),
    );
  });
  await act(async () => button("Show more")!.click());
  expect(requested.at(-1)?.limit).toBe(150);
  expect(container.textContent).toContain("Upcoming60");
  expect(button("Show more")).toBeUndefined();
  await act(async () => root.unmount());
});
