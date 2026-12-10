import { describe, expect, it } from "vitest";
import {
  CONTACT_CANDIDATE_DISMISS_CONFIRMATION,
  contactCandidateAcceptVariables,
  contactCandidatePayload,
  sortContactCandidatesByScore,
} from "./email-intelligence";
import { shouldShowContactCandidateAdminControls } from "./admin";

const candidate = (id: string, likelihood: number) => ({
  id,
  kind: "contact_candidate",
  payload: {
    likelihood,
    category: "program_officer_or_foundation_staff",
    suggestedFirstName: "Maya",
    suggestedLastName: "Nguyen",
    suggestedTitle: "Program Officer",
    suggestedOrganizationName: "Example Foundation",
    suggestedOrganizationId: "org_example",
    rationale: "Works on an aligned education program.",
    sourceMessages: [
      { gmailMessageId: `gmail-${id}`, subject: "Introduction" },
    ],
  },
});

describe("People worth knowing review UI data", () => {
  it("exposes the score, rationale, suggested affiliation, and source links", () => {
    const payload = contactCandidatePayload(candidate("one", 82));
    expect(payload).toMatchObject({
      likelihood: 82,
      rationale: "Works on an aligned education program.",
      suggestedOrganizationId: "org_example",
      sourceMessages: [{ gmailMessageId: "gmail-one" }],
    });
  });

  it("sorts candidate proposals by likelihood before rendering the review queue", () => {
    expect(
      sortContactCandidatesByScore([
        candidate("low", 50),
        candidate("high", 91),
        candidate("middle", 67),
      ]).map((proposal) => proposal.id),
    ).toEqual(["high", "middle", "low"]);
  });

  it("sends the created person id to the dedicated acceptance endpoint", () => {
    expect(contactCandidateAcceptVariables("proposal_1", "person_1")).toEqual({
      id: "proposal_1",
      data: { createdPersonId: "person_1" },
    });
  });

  it("uses the explicit permanent-dismissal confirmation", () => {
    expect(CONTACT_CANDIDATE_DISMISS_CONFIRMATION).toBe(
      "Dismiss and never suggest this sender again?",
    );
  });

  it("does not render sender suppression or scan controls for non-admins", () => {
    expect(shouldShowContactCandidateAdminControls(false)).toBe(false);
    expect(shouldShowContactCandidateAdminControls(true)).toBe(true);
  });
});
