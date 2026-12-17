import type { CommitmentEvidenceLevel } from "@workspace/api-client-react";

/** How strong the evidence of a donor's yes is (separate from gift vs pledge). */
export const EVIDENCE_LEVEL_LABEL: Record<CommitmentEvidenceLevel, string> = {
  verbal: "Verbal",
  informal_written: "Informal written",
  formal_agreement: "Formal agreement",
};

export const EVIDENCE_LEVEL_HELP: Record<CommitmentEvidenceLevel, string> = {
  verbal: "Said out loud. Recorded with the date and who heard it.",
  informal_written: "An email or message. Recorded with a link to it.",
  formal_agreement: "A signed agreement or grant letter.",
};

export const EVIDENCE_LEVELS: CommitmentEvidenceLevel[] = [
  "verbal",
  "informal_written",
  "formal_agreement",
];

export function evidenceLevelRank(level: CommitmentEvidenceLevel | null | undefined): number {
  return level ? EVIDENCE_LEVELS.indexOf(level) : -1;
}
