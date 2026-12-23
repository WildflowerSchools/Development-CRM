import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { MeetingAIErrorNotice, MeetingProcessingAction, meetingAIErrorMessage } from "./meeting-processing-action";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

describe("meeting processing failure UI", () => {
  it("keeps the server message visible after pending resets without changing unsaved source notes", async () => {
    const host = document.createElement("div"), root = createRoot(host);
    let fail!: (error: unknown) => void;
    const process = vi.fn(() => new Promise<void>((_resolve, reject) => { fail = reject; }));
    const message = "Meeting processing is unavailable. Your unsaved notes are unchanged; try again.";
    function WorkspaceSources() {
      const [error, setError] = useState<string | null>(null);
      const [notes, setNotes] = useState("Unsaved source notes");
      return <><textarea value={notes} onChange={e => setNotes(e.target.value)} />
        <MeetingProcessingAction disabled={false} process={process} onError={setError} />
        <MeetingAIErrorNotice message={error} /></>;
    }
    await act(async () => root.render(<WorkspaceSources />));
    const button = host.querySelector<HTMLButtonElement>("button")!;
    await act(async () => button.click());
    expect(button.disabled).toBe(true);
    expect(button.textContent).toBe("Processing notes (up to 2 minutes)…");
    await act(async () => fail({ data: { error: message } }));
    expect(button.disabled).toBe(false);
    expect(button.textContent).toBe("Process notes");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(message);
    expect(host.querySelector("textarea")?.value).toBe("Unsaved source notes");
    expect(process).toHaveBeenCalledOnce();
    await act(async () => root.unmount());
  });
  it("prefers a server message over a generic HTTP error", () => {
    expect(meetingAIErrorMessage(Object.assign(new Error("HTTP 503"), { data: { message: "Try again later." } })))
      .toBe("Try again later.");
  });
});
