import { useState } from "react";
import type {
  OpportunityCommitmentPath,
  OpportunityOrPledgeDetail,
} from "@workspace/api-client-react";
import { RelatedCard } from "@/components/record-layout";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { AddCommitmentEvidenceDialog } from "@/components/commitment-action-dialogs";
import { useUserNameMap } from "@/components/user-picker";
import { EVIDENCE_LEVEL_LABEL } from "@/lib/commitment-evidence";
import { formatCurrency, formatDate, formatEnum } from "@/lib/format";

// The path is how the money will come; the evidence level (shown separately)
// is how strong the yes is.
const PATH_LABEL: Record<OpportunityCommitmentPath, string> = {
  gift: "Gift",
  written_pledge: "Pledge, signed agreement expected",
  verbal_pledge: "Pledge, no signed agreement expected",
};

export function CommitmentLifecycleCard({
  opp,
}: {
  opp: OpportunityOrPledgeDetail;
}) {
  const [addingEvidence, setAddingEvidence] = useState(false);
  const userNames = useUserNameMap();
  const hasCommitment = !!(opp.commitmentPath || opp.pledgeCommittedAt);
  const evidence = opp.commitmentEvidence ?? [];
  const canAddEvidence =
    hasCommitment &&
    !opp.archivedAt &&
    !opp.lossType &&
    opp.commitmentEvidenceLevel !== "formal_agreement";
  const pendingPledge =
    !opp.pledgeCommittedAt &&
    (opp.commitmentPath === "written_pledge" ||
      opp.commitmentPath === "verbal_pledge");
  const awaitingGift =
    !opp.pledgeCommittedAt &&
    opp.commitmentPath === "gift" &&
    Number(opp.paidAmount ?? 0) <= 0;

  const summary = opp.pledgeCommittedAt
    ? `${PATH_LABEL[opp.commitmentPath as OpportunityCommitmentPath] ?? "Pledge"} finalized ${formatDate(opp.pledgeCommittedAt)}`
    : awaitingGift
      ? "Verbally committed stand-alone gift; waiting for actual payment."
      : pendingPledge
        ? `${PATH_LABEL[opp.commitmentPath as OpportunityCommitmentPath]} anticipated; complete the pledge requirements and finalize it.`
        : Number(opp.paidAmount ?? 0) > 0
          ? "Completed as a stand-alone gift when the money arrived."
          : "No positive commitment recorded yet.";

  return (
    <RelatedCard title="Commitment lifecycle">
      <div className="space-y-3 px-2 py-1 text-sm">
        <p>{summary}</p>
        <div className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs">
          <div>
            <div className="text-muted-foreground">Expected path</div>
            <div>
              {opp.commitmentPath ? PATH_LABEL[opp.commitmentPath] : "—"}
            </div>
          </div>
          <div>
            <div className="text-muted-foreground">Verbal confirmation</div>
            <div>{formatDate(opp.verbalCommitmentAt)}</div>
          </div>
          <div>
            <div className="text-muted-foreground">Actual outcome</div>
            <div>
              {opp.outcomeType ? (
                <Badge variant="outline">{formatEnum(opp.outcomeType)}</Badge>
              ) : (
                "—"
              )}
            </div>
          </div>
          <div>
            <div className="text-muted-foreground">Confirmed amount</div>
            <div>{formatCurrency(opp.awardedAmount)}</div>
          </div>
          <div>
            <div className="text-muted-foreground">Evidence</div>
            <div data-testid="text-commitment-evidence-level">
              {opp.commitmentEvidenceLevel ? (
                <Badge
                  variant={
                    opp.commitmentEvidenceLevel === "formal_agreement"
                      ? "default"
                      : "outline"
                  }
                >
                  {EVIDENCE_LEVEL_LABEL[opp.commitmentEvidenceLevel]}
                </Badge>
              ) : (
                "—"
              )}
            </div>
          </div>
        </div>
        {hasCommitment ? (
          <div className="space-y-1 text-xs">
            <div className="flex items-center justify-between">
              <div className="text-muted-foreground">Evidence history</div>
              {canAddEvidence ? (
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7"
                  onClick={() => setAddingEvidence(true)}
                  data-testid="button-add-commitment-evidence"
                >
                  Add evidence
                </Button>
              ) : null}
            </div>
            {evidence.length === 0 ? (
              <p className="text-muted-foreground">
                {opp.grantLetterUrl
                  ? "Grant letter on file."
                  : "Recorded before evidence levels; who heard it was not recorded."}
              </p>
            ) : (
              <ul className="space-y-1" data-testid="list-commitment-evidence">
                {evidence.map((item) => (
                  <li key={item.id}>
                    <span className="font-medium">
                      {EVIDENCE_LEVEL_LABEL[item.level]}
                    </span>{" "}
                    {formatDate(item.evidenceDate)}
                    {item.level === "verbal"
                      ? `, heard by ${
                          item.heardByName ??
                          (item.heardByUserId
                            ? (userNames.get(item.heardByUserId) ?? "a CRM user")
                            : "someone not recorded")
                        }`
                      : null}
                    {item.evidenceUrl ? (
                      <>
                        {", "}
                        <a
                          href={item.evidenceUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="underline"
                        >
                          {item.evidenceFilename ?? "link"}
                        </a>
                      </>
                    ) : null}
                    {item.note ? (
                      <span className="text-muted-foreground"> · {item.note}</span>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : null}
        {pendingPledge ? (
          <p className="text-xs text-muted-foreground">
            Written pledges require a pledge document. Fixed commitments require
            allocations and an expected-payment schedule totaling the confirmed
            amount. Conditional allocations require condition text.
          </p>
        ) : null}
      </div>
      <AddCommitmentEvidenceDialog
        opp={opp}
        open={addingEvidence}
        onOpenChange={setAddingEvidence}
      />
    </RelatedCard>
  );
}
