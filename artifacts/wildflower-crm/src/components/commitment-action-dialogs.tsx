import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  getGetOpportunityOrPledgeQueryKey,
  getListOpportunitiesAndPledgesQueryKey,
  useAddCommitmentEvidence,
  useFinalizePledge,
  useListUsers,
  useRecordVerbalCommitment,
  type CommitmentEvidenceLevel,
  type OpportunityCommitmentPath,
  type OpportunityOrPledgeDetail,
} from "@workspace/api-client-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { userDisplayName, hasUsableIdentity } from "@/components/user-picker";
import {
  EVIDENCE_LEVELS,
  EVIDENCE_LEVEL_HELP,
  EVIDENCE_LEVEL_LABEL,
  evidenceLevelRank,
} from "@/lib/commitment-evidence";

const SELECT_CLASS =
  "flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm";

type EvidenceDraft = {
  level: CommitmentEvidenceLevel;
  heardByUserId: string;
  heardByName: string;
  evidenceUrl: string;
  evidenceFilename: string;
  note: string;
};

const EMPTY_EVIDENCE: EvidenceDraft = {
  level: "verbal",
  heardByUserId: "",
  heardByName: "",
  evidenceUrl: "",
  evidenceFilename: "",
  note: "",
};

function evidenceReady(draft: EvidenceDraft): boolean {
  if (draft.level === "verbal") {
    // Blank means the person recording it heard it.
    return draft.heardByUserId !== "__other__" || !!draft.heardByName.trim();
  }
  if (!/^https?:\/\//i.test(draft.evidenceUrl.trim())) return false;
  return draft.level !== "formal_agreement" || !!draft.evidenceFilename.trim();
}

function evidencePayload(draft: EvidenceDraft) {
  const clean = (v: string) => (v.trim() ? v.trim() : undefined);
  return draft.level === "verbal"
    ? {
        heardByUserId:
          draft.heardByUserId === "__other__" ? undefined : clean(draft.heardByUserId),
        heardByName:
          draft.heardByUserId === "__other__" ? clean(draft.heardByName) : undefined,
        note: clean(draft.note),
      }
    : {
        evidenceUrl: clean(draft.evidenceUrl),
        evidenceFilename: clean(draft.evidenceFilename),
        note: clean(draft.note),
      };
}

/** Level choice plus the fields each level needs. */
function EvidenceFields({
  draft,
  onChange,
  levels,
  idBase,
}: {
  draft: EvidenceDraft;
  onChange: (next: EvidenceDraft) => void;
  levels: CommitmentEvidenceLevel[];
  idBase: string;
}) {
  const { data: users } = useListUsers();
  const activeUsers = (users ?? []).filter(
    (u) => !u.archivedAt && hasUsableIdentity(u),
  );
  return (
    <div className="space-y-3 rounded-md border p-3">
      <div className="space-y-1.5">
        <Label htmlFor={`${idBase}-level`}>How did they say yes?</Label>
        <select
          id={`${idBase}-level`}
          className={SELECT_CLASS}
          value={draft.level}
          onChange={(e) =>
            onChange({ ...draft, level: e.target.value as CommitmentEvidenceLevel })
          }
          data-testid={`${idBase}-level`}
        >
          {levels.map((level) => (
            <option key={level} value={level}>
              {EVIDENCE_LEVEL_LABEL[level]}
            </option>
          ))}
        </select>
        <p className="text-xs text-muted-foreground">
          {EVIDENCE_LEVEL_HELP[draft.level]}
        </p>
      </div>
      {draft.level === "verbal" ? (
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <Label htmlFor={`${idBase}-heard-by`}>Who heard it</Label>
            <select
              id={`${idBase}-heard-by`}
              className={SELECT_CLASS}
              value={draft.heardByUserId}
              onChange={(e) => onChange({ ...draft, heardByUserId: e.target.value })}
              data-testid={`${idBase}-heard-by`}
            >
              <option value="">Me</option>
              {activeUsers.map((u) => (
                <option key={u.id} value={u.id}>
                  {userDisplayName(u)}
                </option>
              ))}
              <option value="__other__">Someone else (type a name)</option>
            </select>
          </div>
          {draft.heardByUserId === "__other__" ? (
            <div className="space-y-1.5">
              <Label htmlFor={`${idBase}-heard-by-name`}>Name</Label>
              <Input
                id={`${idBase}-heard-by-name`}
                value={draft.heardByName}
                onChange={(e) => onChange({ ...draft, heardByName: e.target.value })}
              />
            </div>
          ) : null}
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <Label htmlFor={`${idBase}-url`}>
              {draft.level === "formal_agreement"
                ? "Link to the signed agreement"
                : "Link to the email or message"}
            </Label>
            <Input
              id={`${idBase}-url`}
              placeholder="https://"
              value={draft.evidenceUrl}
              onChange={(e) => onChange({ ...draft, evidenceUrl: e.target.value })}
              data-testid={`${idBase}-url`}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${idBase}-filename`}>
              Display name{draft.level === "formal_agreement" ? "" : " (optional)"}
            </Label>
            <Input
              id={`${idBase}-filename`}
              value={draft.evidenceFilename}
              onChange={(e) => onChange({ ...draft, evidenceFilename: e.target.value })}
            />
          </div>
        </div>
      )}
      <div className="space-y-1.5">
        <Label htmlFor={`${idBase}-note`}>Note (optional)</Label>
        <Textarea
          id={`${idBase}-note`}
          rows={2}
          value={draft.note}
          onChange={(e) => onChange({ ...draft, note: e.target.value })}
        />
      </div>
    </div>
  );
}

const PATH_TITLE: Record<OpportunityCommitmentPath, string> = {
  gift: "Record a commitment: one payment",
  written_pledge: "Record a commitment: pledge, signed agreement expected",
  verbal_pledge: "Record a commitment: pledge, no signed agreement expected",
};

const PATH_DESCRIPTION: Record<OpportunityCommitmentPath, string> = {
  gift: "This remains an opportunity awaiting actual payment. The gift will be created only when received payment evidence is selected.",
  written_pledge:
    "This remains an opportunity awaiting the signed agreement and completed pledge plan. It is not a pledge until finalized.",
  verbal_pledge:
    "Record the pledge terms agreed without a signed agreement. Complete its amount, allocations, payment plan, and conditions before finalizing it as a pledge.",
};

async function refreshOpportunity(
  queryClient: ReturnType<typeof useQueryClient>,
  id: string,
) {
  await Promise.all([
    queryClient.invalidateQueries({
      queryKey: getGetOpportunityOrPledgeQueryKey(id),
    }),
    queryClient.invalidateQueries({
      queryKey: getListOpportunitiesAndPledgesQueryKey(),
    }),
  ]);
}

export function VerbalCommitmentDialog({
  opp,
  path,
  open,
  onOpenChange,
}: {
  opp: OpportunityOrPledgeDetail;
  path: OpportunityCommitmentPath;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [commitmentDate, setCommitmentDate] = useState("");
  const [confirmedAmount, setConfirmedAmount] = useState("");
  const [expectedDate, setExpectedDate] = useState("");
  const [evidence, setEvidence] = useState<EvidenceDraft>(EMPTY_EVIDENCE);

  useEffect(() => {
    if (!open) return;
    setEvidence(EMPTY_EVIDENCE);
    setCommitmentDate(
      opp.verbalCommitmentAt ?? new Date().toISOString().slice(0, 10),
    );
    setConfirmedAmount(opp.awardedAmount ?? opp.askAmount ?? "");
    setExpectedDate(opp.projectedCloseDate ?? "");
  }, [
    open,
    opp.awardedAmount,
    opp.askAmount,
    opp.projectedCloseDate,
    opp.verbalCommitmentAt,
  ]);

  const record = useRecordVerbalCommitment({
    mutation: {
      onSuccess: async () => {
        await refreshOpportunity(queryClient, opp.id);
        onOpenChange(false);
        toast({
          title:
            path === "verbal_pledge"
              ? "Informal verbal pledge setup recorded"
              : "Verbal commitment recorded",
        });
      },
      onError: (error: unknown) =>
        toast({
          title: "Could not record commitment",
          description:
            error instanceof Error ? error.message : "Something went wrong.",
          variant: "destructive",
        }),
    },
  });

  const canSubmit =
    !!commitmentDate &&
    Number(confirmedAmount) > 0 &&
    evidenceReady(evidence) &&
    !record.isPending;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!record.isPending) onOpenChange(next);
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{PATH_TITLE[path]}</DialogTitle>
          <DialogDescription>{PATH_DESCRIPTION[path]}</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor={`commitment-date-${path}`}>Commitment date</Label>
              <Input
                id={`commitment-date-${path}`}
                type="date"
                value={commitmentDate}
                onChange={(event) => setCommitmentDate(event.target.value)}
                data-testid={`input-commitment-date-${path}`}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`commitment-amount-${path}`}>
                Confirmed amount
              </Label>
              <Input
                id={`commitment-amount-${path}`}
                type="number"
                min="0.01"
                step="0.01"
                value={confirmedAmount}
                onChange={(event) => setConfirmedAmount(event.target.value)}
                data-testid={`input-commitment-amount-${path}`}
              />
            </div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`commitment-expected-${path}`}>
              {path === "gift"
                ? "Expected payment date (optional)"
                : path === "written_pledge"
                  ? "Expected pledge-document date (optional)"
                  : "Expected first-payment or finalization date (optional)"}
            </Label>
            <Input
              id={`commitment-expected-${path}`}
              type="date"
              value={expectedDate}
              onChange={(event) => setExpectedDate(event.target.value)}
              data-testid={`input-commitment-expected-${path}`}
            />
          </div>
          <EvidenceFields
            draft={evidence}
            onChange={setEvidence}
            levels={["verbal", "informal_written"]}
            idBase={`commitment-evidence-${path}`}
          />
        </div>
        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={record.isPending}
          >
            Cancel
          </Button>
          <Button
            disabled={!canSubmit}
            onClick={() =>
              record.mutate({
                id: opp.id,
                data: {
                  commitmentPath: path,
                  verbalCommitmentAt: commitmentDate,
                  confirmedAmount,
                  expectedDate: expectedDate || null,
                  evidence: {
                    level: evidence.level as "verbal" | "informal_written",
                    ...evidencePayload(evidence),
                  },
                },
              })
            }
            data-testid={`button-save-commitment-${path}`}
          >
            {record.isPending ? "Saving…" : "Save commitment"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function FinalizePledgeDialog({
  opp,
  open,
  onOpenChange,
  onFinalized,
}: {
  opp: OpportunityOrPledgeDetail;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onFinalized?: () => void;
}) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [pledgeDate, setPledgeDate] = useState("");

  useEffect(() => {
    if (open) {
      setPledgeDate(
        opp.verbalCommitmentAt ?? new Date().toISOString().slice(0, 10),
      );
    }
  }, [open, opp.verbalCommitmentAt]);

  const finalize = useFinalizePledge({
    mutation: {
      onSuccess: async () => {
        await refreshOpportunity(queryClient, opp.id);
        onOpenChange(false);
        toast({ title: "Pledge finalized" });
        onFinalized?.();
      },
      onError: (error: unknown) =>
        toast({
          title: "Pledge is not ready",
          description:
            error instanceof Error ? error.message : "Something went wrong.",
          variant: "destructive",
        }),
    },
  });

  const written = opp.commitmentPath === "written_pledge";

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!finalize.isPending) onOpenChange(next);
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            Finalize {written ? "written" : "informal verbal"} pledge
          </DialogTitle>
          <DialogDescription>
            The system will verify the committed amount, allocations, payment
            plan, conditions, and {written ? "pledge document" : "pledge terms"}
            .
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5">
          <Label htmlFor="finalize-pledge-date">Commitment date</Label>
          <Input
            id="finalize-pledge-date"
            type="date"
            value={pledgeDate}
            onChange={(event) => setPledgeDate(event.target.value)}
            data-testid="input-finalize-pledge-date"
          />
        </div>
        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={finalize.isPending}
          >
            Cancel
          </Button>
          <Button
            disabled={!pledgeDate || finalize.isPending}
            onClick={() =>
              finalize.mutate({
                id: opp.id,
                data: { pledgeCommittedAt: pledgeDate },
              })
            }
            data-testid="button-finalize-pledge"
          >
            {finalize.isPending ? "Checking…" : "Finalize pledge"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function AddCommitmentEvidenceDialog({
  opp,
  open,
  onOpenChange,
}: {
  opp: OpportunityOrPledgeDetail;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const allowed = EVIDENCE_LEVELS.filter(
    (level) => evidenceLevelRank(level) >= evidenceLevelRank(opp.commitmentEvidenceLevel ?? null),
  );
  const [evidenceDate, setEvidenceDate] = useState("");
  const [evidence, setEvidence] = useState<EvidenceDraft>(EMPTY_EVIDENCE);

  useEffect(() => {
    if (!open) return;
    setEvidenceDate(new Date().toISOString().slice(0, 10));
    const next = allowed.find((l) => evidenceLevelRank(l) > evidenceLevelRank(opp.commitmentEvidenceLevel ?? null)) ?? allowed[allowed.length - 1] ?? "formal_agreement";
    setEvidence({ ...EMPTY_EVIDENCE, level: next });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, opp.commitmentEvidenceLevel]);

  const add = useAddCommitmentEvidence({
    mutation: {
      onSuccess: async () => {
        await refreshOpportunity(queryClient, opp.id);
        onOpenChange(false);
        toast({ title: "Commitment evidence added" });
      },
      onError: (error: unknown) =>
        toast({
          title: "Could not add evidence",
          description:
            error instanceof Error ? error.message : "Something went wrong.",
          variant: "destructive",
        }),
    },
  });

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!add.isPending) onOpenChange(next);
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add commitment evidence</DialogTitle>
          <DialogDescription>
            A commitment can move up a level (verbal, then an email, then a
            signed agreement). Earlier evidence stays in the history. A signed
            agreement also becomes the grant letter.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="evidence-date">Date of this evidence</Label>
            <Input
              id="evidence-date"
              type="date"
              value={evidenceDate}
              onChange={(e) => setEvidenceDate(e.target.value)}
              data-testid="input-evidence-date"
            />
          </div>
          <EvidenceFields
            draft={evidence}
            onChange={setEvidence}
            levels={allowed}
            idBase="add-evidence"
          />
        </div>
        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={add.isPending}
          >
            Cancel
          </Button>
          <Button
            disabled={!evidenceDate || !evidenceReady(evidence) || add.isPending}
            onClick={() =>
              add.mutate({
                id: opp.id,
                data: {
                  level: evidence.level,
                  evidenceDate,
                  ...evidencePayload(evidence),
                },
              })
            }
            data-testid="button-save-evidence"
          >
            {add.isPending ? "Saving…" : "Add evidence"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
