import { isAutoResponder, isBounceSender, isBulkSender } from "./intelDetectors";
import { DEFAULT_INTERNAL_DOMAINS } from "./emailMatcher";

export type ContactCandidatePrefilterReason =
  | "eligible"
  | "missing_sender"
  | "list_header"
  | "bulk_precedence"
  | "bulk_sender"
  | "internal_domain"
  | "auto_reply"
  | "bounce"
  | "suppressed"
  | "pending_exists";

export interface ContactCandidatePrefilterInput {
  sender: string | null | undefined;
  headers: Readonly<Record<string, string | null | undefined>>;
  subject?: string | null;
  bodyText?: string | null;
  bodyHtml?: string | null;
  internalDomains?: ReadonlySet<string>;
  isSuppressed?: boolean;
  hasPendingCandidate?: boolean;
}

export interface ContactCandidatePrefilterResult {
  eligible: boolean;
  reason: ContactCandidatePrefilterReason;
}

function header(input: ContactCandidatePrefilterInput, name: string): string {
  return input.headers[name] ?? input.headers[name.toLowerCase()] ?? "";
}

/** Deterministic, no-I/O screen for unknown inbound senders before scoring. */
export function prefilterContactCandidate(
  input: ContactCandidatePrefilterInput,
): ContactCandidatePrefilterResult {
  const sender = input.sender?.trim().toLowerCase();
  if (!sender || !sender.includes("@")) return { eligible: false, reason: "missing_sender" };
  if (header(input, "List-Unsubscribe") || header(input, "List-Id")) {
    return { eligible: false, reason: "list_header" };
  }
  if (/^(bulk|list|junk)$/i.test(header(input, "Precedence").trim())) {
    return { eligible: false, reason: "bulk_precedence" };
  }
  const domain = sender.slice(sender.lastIndexOf("@") + 1);
  const internalDomains = input.internalDomains ?? new Set(DEFAULT_INTERNAL_DOMAINS);
  if (internalDomains.has(domain)) return { eligible: false, reason: "internal_domain" };
  if (isBounceSender(sender)) return { eligible: false, reason: "bounce" };
  const autoSubmitted = header(input, "Auto-Submitted").trim().toLowerCase();
  if (autoSubmitted && autoSubmitted !== "no") {
    return { eligible: false, reason: "auto_reply" };
  }
  if (isAutoResponder(input.subject ?? null, input.bodyText ?? null)) {
    return { eligible: false, reason: "auto_reply" };
  }
  if (input.isSuppressed) return { eligible: false, reason: "suppressed" };
  if (input.hasPendingCandidate) return { eligible: false, reason: "pending_exists" };
  if (isBulkSender(sender, input.bodyText ?? null, input.bodyHtml ?? null)) {
    return { eligible: false, reason: "bulk_sender" };
  }
  return { eligible: true, reason: "eligible" };
}
