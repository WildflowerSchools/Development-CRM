import { useState } from "react";
import { Button } from "./ui/button";

const UNAVAILABLE = "Meeting processing is unavailable. Your unsaved notes are unchanged; try again.";

export function meetingAIErrorMessage(error: unknown): string {
  const data = (error as { data?: { message?: unknown; error?: unknown } } | null)?.data;
  if (typeof data?.message === "string" && data.message.trim()) return data.message;
  if (typeof data?.error === "string" && data.error.trim()) return data.error;
  return error instanceof Error ? error.message : UNAVAILABLE;
}

export function MeetingAIErrorNotice({ message }: { message: string | null }) {
  return message ? <p role="alert" data-testid="meeting-ai-error"
    className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">{message}</p> : null;
}

/** Keep failures visible after the pending button resets; never change sources. */
export function MeetingProcessingAction({ disabled, process, onError }: {
  disabled: boolean;
  process: () => Promise<void>;
  onError: (message: string | null) => void;
}) {
  const [pending, setPending] = useState(false);
  async function run() {
    setPending(true);
    onError(null);
    try { await process(); }
    catch (error) { onError(meetingAIErrorMessage(error)); }
    finally { setPending(false); }
  }
  return <Button type="button" size="sm" disabled={disabled || pending}
    onClick={() => void run()} data-testid="button-process-notes">
    {pending ? "Processing notes (up to 2 minutes)…" : "Process notes"}
  </Button>;
}
