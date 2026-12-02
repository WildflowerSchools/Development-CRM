import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import type { CalendarEvent } from "@workspace/api-client-react";
import { MeetingAttendeeLine } from "./meeting-attendee-line";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
describe("shared meeting attendee line", () => {
  it("links CRM people, shows their organizations and preserves remaining external invitees", async () => {
    const event = {
      id: "meeting",
      meetingAttendees: [
        { personId: "crm-person", name: "Foundation Guest", email: "guest@example.org", organizations: [{ id: "org", name: "Example Foundation" }] },
        { personId: null, name: "new@example.org", email: "new@example.org", organizations: [] },
      ],
      inclusionReviewPending: false,
    } as unknown as CalendarEvent;
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () => root.render(<MeetingAttendeeLine event={event} />));
    expect(host.querySelector("a")?.getAttribute("href")).toBe("/people/crm-person");
    expect(host.textContent).toContain("Foundation Guest (Example Foundation); new@example.org");
    expect(host.querySelector("button")).toBeNull();
    expect(host.textContent).not.toContain("Inclusion review");
    await act(async () => root.render(<MeetingAttendeeLine event={{ ...event, meetingAttendees: [], inclusionReviewPending: true }} />));
    expect(host.textContent).toContain("Kept visible until you confirm archive");
    await act(async () => root.unmount());
  });
  it("caps 105 invitees at four, preserves CRM links and order, and expands/collapses without navigating the row", async () => {
    const attendees = Array.from({ length: 105 }, (_, index) => ({
      personId: index < 2 ? `person-${index}` : null,
      name: index < 2 ? `CRM Guest ${index}` : `invitee-${index}@example.org`,
      email: `invitee-${index}@example.org`,
      organizations: index < 2 ? [{ id: "org", name: "Example Foundation" }] : [],
    }));
    const event = { id: "coalition", meetingAttendees: attendees } as unknown as CalendarEvent;
    const host = document.createElement("div");
    const root = createRoot(host);
    const navigateRow = vi.fn();
    const render = (meeting: CalendarEvent) =>
      <div onClick={navigateRow}><MeetingAttendeeLine event={meeting} /></div>;
    await act(async () => root.render(render(event)));
    const button = () => host.querySelector("button")!;
    expect(host.querySelectorAll("a")).toHaveLength(2);
    expect(host.querySelector("a")?.getAttribute("href")).toBe("/people/person-0");
    expect(host.textContent).toContain("CRM Guest 0 (Example Foundation); CRM Guest 1 (Example Foundation); invitee-2@example.org; invitee-3@example.org");
    expect(host.textContent).not.toContain("invitee-4@example.org");
    expect(button().textContent).toBe("+101 more");
    expect(button().getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector("span")?.id).toBe(button().getAttribute("aria-controls"));

    await act(async () => button().click());
    expect(button().getAttribute("aria-expanded")).toBe("true");
    expect(button().textContent).toBe("Show fewer");
    expect(host.textContent).toContain("invitee-104@example.org");
    expect(navigateRow).not.toHaveBeenCalled();
    expect(event.meetingAttendees).toHaveLength(105);

    await act(async () => button().click());
    expect(button().textContent).toBe("+101 more");
    expect(host.textContent).not.toContain("invitee-104@example.org");
    await act(async () => button().click());
    await act(async () => root.render(render({ ...event, id: "different-meeting" })));
    expect(button().getAttribute("aria-expanded")).toBe("false");
    await act(async () => root.unmount());
  });
  it("keeps expansion independent for each meeting and assigns unique accessible targets", async () => {
    const attendees = Array.from({ length: 6 }, (_, index) => ({
      personId: null, name: `Guest ${index}`, email: `${index}@example.org`, organizations: [],
    }));
    const first = { id: "first", meetingAttendees: attendees } as unknown as CalendarEvent;
    const second = { ...first, id: "second" };
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () => root.render(<>
      <MeetingAttendeeLine event={first} />
      <MeetingAttendeeLine event={second} />
    </>));
    const buttons = host.querySelectorAll("button");
    expect(buttons).toHaveLength(2);
    expect(buttons[0].getAttribute("aria-controls")).not.toBe(buttons[1].getAttribute("aria-controls"));
    await act(async () => buttons[0].click());
    expect(buttons[0].getAttribute("aria-expanded")).toBe("true");
    expect(buttons[1].getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector('[data-testid="meeting-attendees-first"]')?.textContent).toContain("Guest 5");
    expect(host.querySelector('[data-testid="meeting-attendees-second"]')?.textContent).not.toContain("Guest 5");
    await act(async () => buttons[0].click());
    expect(buttons[0].getAttribute("aria-expanded")).toBe("false");
    await act(async () => root.unmount());
  });
  it("shows all four invitees without a toggle and preserves the empty fallback", async () => {
    const host = document.createElement("div");
    const root = createRoot(host);
    const event = {
      id: "four",
      meetingAttendees: Array.from({ length: 4 }, (_, index) => ({
        personId: null, name: `Guest ${index}`, email: `${index}@example.org`, organizations: [],
      })),
    } as unknown as CalendarEvent;
    await act(async () => root.render(<MeetingAttendeeLine event={event} />));
    expect(host.textContent).toBe("Guest 0; Guest 1; Guest 2; Guest 3");
    expect(host.querySelector("button")).toBeNull();
    await act(async () => root.render(<MeetingAttendeeLine event={{ ...event, meetingAttendees: [] }} />));
    expect(host.textContent).toBe("No linked external CRM attendee");
    expect(host.querySelector("button")).toBeNull();
    await act(async () => root.unmount());
  });
});
