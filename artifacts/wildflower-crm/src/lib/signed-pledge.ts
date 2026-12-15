export type SignedPledgeRecordingEligibility = {
  pledgeCommittedAt?: string | null;
  isWriteOff?: boolean | null;
  archivedAt?: string | null;
  lossType?: string | null;
  payments?: Array<unknown> | null;
};

/**
 * A signed pledge is an open opportunity conversion only. Keep this predicate
 * beside the UI so its menu visibility cannot drift from the product rule.
 */
export function isSignedPledgeRecordingEligible(
  opportunity: SignedPledgeRecordingEligibility,
): boolean {
  return (
    !opportunity.pledgeCommittedAt &&
    !opportunity.isWriteOff &&
    !opportunity.archivedAt &&
    !opportunity.lossType &&
    (opportunity.payments?.length ?? 0) === 0
  );
}
