import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  connectedUsers: vi.fn(),
  gmail: vi.fn(),
  calendar: vi.fn(),
  error: vi.fn(),
}));

vi.mock("@workspace/db", () => ({
  db: { select: () => ({ from: () => ({ where: mocks.connectedUsers }) }) },
}));
vi.mock("./gmailBackfill", () => ({
  backfillEmailAddressForUser: mocks.gmail,
}));
vi.mock("./calendarSync", () => ({
  backfillCalendarAddressForUser: mocks.calendar,
}));
vi.mock("./logger", () => ({
  logger: { info: vi.fn(), error: mocks.error },
}));

import { queueContactHistoryBackfill } from "./contactHistoryBackfill";

let running = 0;
let maxRunning = 0;
let finished: string[] = [];

/** A source import that takes a moment and records how many overlap. */
function source(name: string) {
  return async (userId: string, emailAddress: string) => {
    running++;
    maxRunning = Math.max(maxRunning, running);
    await new Promise((resolve) => setTimeout(resolve, 2));
    running--;
    finished.push(`${emailAddress} ${userId} ${name}`);
    return { ok: true };
  };
}

function link(name: string) {
  queueContactHistoryBackfill({
    personId: `person-${name}`,
    emailAddress: `${name}@example.org`,
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  running = 0;
  maxRunning = 0;
  finished = [];
  mocks.connectedUsers.mockResolvedValue([
    { userId: "staff-1" },
    { userId: "staff-2" },
  ]);
  mocks.gmail.mockImplementation(source("gmail"));
  mocks.calendar.mockImplementation(source("calendar"));
});

it("runs one import at a time, in the order the addresses were linked", async () => {
  link("ada");
  link("bo");
  link("cy");
  await vi.waitFor(() => expect(finished).toHaveLength(12));
  expect(maxRunning).toBe(1);
  expect(finished).toEqual(
    ["ada", "bo", "cy"].flatMap((name) =>
      ["staff-1", "staff-2"].flatMap((userId) => [
        `${name}@example.org ${userId} gmail`,
        `${name}@example.org ${userId} calendar`,
      ]),
    ),
  );
});

it("ignores a repeat of an address that is still waiting, then accepts it again", async () => {
  link("ada");
  link("bo");
  queueContactHistoryBackfill({
    personId: "person-bo",
    emailAddress: " BO@example.org ",
  });
  link("cy");
  await vi.waitFor(() =>
    expect(finished.at(-1)).toBe("cy@example.org staff-2 calendar"),
  );
  expect(finished).toHaveLength(12);

  link("bo");
  await vi.waitFor(() => expect(finished).toHaveLength(16));
});

it("keeps importing from the other accounts when one source fails", async () => {
  mocks.gmail.mockRejectedValueOnce(new Error("connection timeout"));
  link("ada");
  await vi.waitFor(() => expect(finished).toHaveLength(3));
  expect(finished).toEqual([
    "ada@example.org staff-1 calendar",
    "ada@example.org staff-2 gmail",
    "ada@example.org staff-2 calendar",
  ]);
  expect(mocks.error).toHaveBeenCalledTimes(1);
});

it("carries on with the next address when an import cannot start", async () => {
  mocks.connectedUsers.mockRejectedValueOnce(new Error("connection timeout"));
  link("ada");
  link("bo");
  await vi.waitFor(() => expect(finished).toHaveLength(4));
  expect(finished.every((entry) => entry.startsWith("bo@"))).toBe(true);
  expect(mocks.error).toHaveBeenCalledTimes(1);
});
