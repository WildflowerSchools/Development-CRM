import { Link, useRoute } from "wouter";
import { useMemo, useState } from "react";
import {
  getGetFundableProjectCampaignQueryKey,
  useGetFundableProjectCampaign,
} from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { CreateOpportunityDialog } from "@/components/create-opportunity-dialog";
import { UnifiedActivityFeed } from "@/components/unified-activity-feed";

function money(value: string | null | undefined) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  }).format(Number(value ?? 0));
}

function date(value: string | null | undefined) {
  return value ? new Date(`${value}T12:00:00`).toLocaleDateString() : "—";
}

function ProgressPart({
  label,
  value,
  goal,
  tone,
}: {
  label: string;
  value: string;
  goal: number;
  tone: string;
}) {
  const amount = Number(value);
  const percent = goal > 0 ? Math.round((amount / goal) * 100) : 0;
  return (
    <div className="space-y-1">
      <div className="flex items-baseline justify-between gap-2 text-sm">
        <span className="font-medium">{label}</span>
        <span className="tabular-nums">{money(value)} <span className="text-muted-foreground">({percent}%)</span></span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-muted">
        <div className={`h-full ${tone}`} style={{ width: `${Math.min(percent, 100)}%` }} />
      </div>
    </div>
  );
}

export default function FundableProjectDetail() {
  const [, params] = useRoute("/fundable-projects/:id");
  const id = params?.id ?? "";
  const campaign = useGetFundableProjectCampaign(id, {
    query: {
      enabled: !!id,
      queryKey: getGetFundableProjectCampaignQueryKey(id),
    },
  });
  const [status, setStatus] = useState<"open_pledge" | "all">("open_pledge");

  const prospects = useMemo(() => {
    const rows = campaign.data?.prospects ?? [];
    return status === "all" ? rows : rows.filter((row) => row.status === "open" || row.status === "pledge");
  }, [campaign.data?.prospects, status]);

  if (campaign.isLoading) return <p className="text-sm text-muted-foreground">Loading project…</p>;
  if (!campaign.data) return <p className="text-sm text-muted-foreground">Fundable project not found.</p>;

  const { project } = campaign.data;
  const goal = Number(project.fundraisingGoal ?? 0);
  return (
    <div className="mx-auto max-w-7xl space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <Link href="/fundable-projects" className="text-sm text-muted-foreground hover:underline">Fundable projects</Link>
          <h1 className="mt-2 text-3xl font-semibold tracking-tight">{project.name}</h1>
          {project.description ? <p className="mt-2 max-w-3xl text-muted-foreground">{project.description}</p> : null}
          <p className="mt-2 text-sm text-muted-foreground">
            Fundraising: {date(project.fundraisingStart)} – {project.fundraisingEnd ? date(project.fundraisingEnd) : "ongoing"}
          </p>
        </div>
        <CreateOpportunityDialog
          mode="opportunity"
          fundableProjectId={project.id}
          trigger={<Button>Add prospect</Button>}
        />
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="flex justify-between gap-4">
            <span>Campaign progress</span>
            <span className="tabular-nums">{goal > 0 ? `${money(campaign.data.raised)} of ${money(project.fundraisingGoal)}` : "No goal set"}</span>
          </CardTitle>
        </CardHeader>
        <CardContent className="grid gap-4 md:grid-cols-2">
          <ProgressPart label="Received" value={campaign.data.raised} goal={goal} tone="bg-emerald-600" />
          <ProgressPart label="Committed" value={campaign.data.committed} goal={goal} tone="bg-blue-600" />
          <ProgressPart label="Open opportunity" value={campaign.data.openAsk} goal={goal} tone="bg-amber-500" />
          <ProgressPart label="Weighted open opportunity" value={campaign.data.weightedOpenAsk} goal={goal} tone="bg-violet-500" />
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex flex-row items-center justify-between">
          <CardTitle>Prospects</CardTitle>
          <Button variant="outline" size="sm" onClick={() => setStatus(status === "all" ? "open_pledge" : "all")}>
            {status === "all" ? "Show open + pledge" : "Show all statuses"}
          </Button>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader><TableRow>
              <TableHead>Giver</TableHead><TableHead>Owner</TableHead><TableHead className="text-right">Ask amount</TableHead>
              <TableHead>Stage</TableHead><TableHead>Status</TableHead><TableHead className="text-right">Probability</TableHead>
              <TableHead>Next task</TableHead><TableHead>Last contact</TableHead><TableHead>Projected close</TableHead>
            </TableRow></TableHeader>
            <TableBody>
              {prospects.map((row) => (
                <TableRow key={row.opportunityId} className="cursor-pointer" onClick={() => { window.location.href = `/opportunities/${row.opportunityId}`; }}>
                  <TableCell className="font-medium">{row.giverName}</TableCell>
                  <TableCell className="text-muted-foreground">{row.ownerUserId ?? "—"}</TableCell>
                  <TableCell className="text-right tabular-nums">{money(row.askAmount)}</TableCell>
                  <TableCell>{row.stage ?? "—"}</TableCell>
                  <TableCell><Badge variant="outline">{row.status}</Badge></TableCell>
                  <TableCell className="text-right">{row.winProbability ? `${Math.round(Number(row.winProbability) * 100)}%` : "—"}</TableCell>
                  <TableCell>{row.nextTaskTitle ? <><span>{row.nextTaskTitle}</span><br /><span className="text-xs text-muted-foreground">{date(row.nextTaskDueDate)}</span></> : "—"}</TableCell>
                  <TableCell>{row.lastContactDate ? new Date(row.lastContactDate).toLocaleDateString() : "—"}</TableCell>
                  <TableCell>{date(row.projectedCloseDate)}</TableCell>
                </TableRow>
              ))}
              {!prospects.length ? <TableRow><TableCell colSpan={9} className="py-8 text-center text-muted-foreground">No prospects in this view.</TableCell></TableRow> : null}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <UnifiedActivityFeed
        notesContext={{ fundableProjectId: project.id }}
      />
    </div>
  );
}
