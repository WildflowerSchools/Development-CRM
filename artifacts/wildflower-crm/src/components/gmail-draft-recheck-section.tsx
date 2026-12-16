import { useState } from "react";
import {
  useAdminListGoogleSync,
  useAdminRecheckGmailDrafts,
  getAdminListGoogleSyncQueryKey,
  type GmailDraftRecheckReport,
} from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";

/** Plain-language summary of a re-check result, shown under the buttons. */
export function describeDraftRecheck(report: GmailDraftRecheckReport): string[] {
  const verb = report.dryRun ? "would be" : "were";
  const lines = [
    `${report.currentDrafts} drafts are in this Gmail Drafts folder now.`,
    `${report.messagesMarkedDraft + report.labelChecksMarkedDraft} stored emails ${verb} relabelled as unsent drafts` +
      (report.skipRowsMarkedDraft ? ` (plus ${report.skipRowsMarkedDraft} unmatched headers).` : "."),
    `${report.draftsRetired} old or discarded draft versions ${verb} hidden.`,
  ];
  if (report.draftsMarkedSent) {
    lines.push(`${report.draftsMarkedSent} stored drafts ${verb} marked as sent (Gmail shows them sent).`);
  }
  if (report.goneLeftUnchanged) {
    lines.push(
      `${report.goneLeftUnchanged} older "sent" emails are no longer in Gmail; they are left as they are.`,
    );
  }
  if (report.remaining) {
    lines.push(`${report.remaining} more to check: press Run again to continue.`);
  }
  if (report.errors) lines.push(`${report.errors} Gmail reads failed; running again retries them.`);
  return lines;
}

export default function GmailDraftRecheckSection() {
  const { toast } = useToast();
  const mailboxes = useAdminListGoogleSync({
    query: { queryKey: getAdminListGoogleSyncQueryKey() },
  });
  const [mailboxUserId, setMailboxUserId] = useState<string>("");
  const [lastReport, setLastReport] = useState<GmailDraftRecheckReport | null>(null);
  const recheck = useAdminRecheckGmailDrafts({
    mutation: {
      onSuccess: (report) => {
        setLastReport(report);
        toast({ title: report.dryRun ? "Preview ready (nothing changed)" : "Draft status updated" });
      },
      onError: (error) =>
        toast({
          title: "Re-check failed",
          description: error instanceof Error ? error.message : "Unknown error",
          variant: "destructive",
        }),
    },
  });
  const connected = (mailboxes.data?.data ?? []).filter((row) => row.connected);
  const run = (dryRun: boolean) =>
    recheck.mutate({
      data: { dryRun, ...(mailboxUserId ? { mailboxUserId } : {}) },
    });

  return (
    <Card data-testid="gmail-draft-recheck">
      <CardHeader>
        <CardTitle>Re-check draft status</CardTitle>
        <CardDescription>
          Emails synced before Dec 2, 2026 could be stored as sent even though they were
          unsent Gmail drafts, and old versions of edited drafts could pile up. This checks
          one mailbox against Gmail. Preview changes nothing. Run relabels drafts and hides
          old draft versions; nothing is deleted and every change is in the audit log.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-center gap-3">
          <Select
            value={mailboxUserId}
            onValueChange={(value) => {
              setMailboxUserId(value);
              setLastReport(null);
            }}
          >
            <SelectTrigger className="w-72" data-testid="select-draft-recheck-mailbox">
              <SelectValue placeholder="My mailbox" />
            </SelectTrigger>
            <SelectContent>
              {connected.map((row) => (
                <SelectItem key={row.userId} value={row.userId}>
                  {row.googleEmail ?? row.userEmail}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button
            variant="outline"
            disabled={recheck.isPending}
            onClick={() => run(true)}
            data-testid="btn-draft-recheck-preview"
          >
            {recheck.isPending ? "Checking…" : "Preview"}
          </Button>
          <Button
            disabled={recheck.isPending || !lastReport}
            onClick={() => run(false)}
            data-testid="btn-draft-recheck-run"
          >
            Run
          </Button>
        </div>
        {lastReport ? (
          <ul className="list-disc pl-5 text-sm text-muted-foreground" data-testid="draft-recheck-counts">
            {describeDraftRecheck(lastReport).map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        ) : null}
      </CardContent>
    </Card>
  );
}
