import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  dismissReconciliationMatchQboTodo,
  getListReconciliationMatchQboTodoQueryKey,
  useGetCurrentUser,
  useGetReconciliationMatchStatus,
  useListReconciliationMatchGaps,
  useListReconciliationMatchQboTodo,
} from "@workspace/api-client-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useToast } from "@/hooks/use-toast";
import { formatCurrency, formatDate } from "@/lib/format";

/**
 * Reconciliation status report and Finance's QuickBooks to-do list.
 *
 * Reconciliation itself happens in Claude (crm-reconciliation skill plus the
 * per-person CRM connector). This page shows where things stand: how many
 * match groups are in each derived status, which groups make up each status,
 * and what Finance has been asked to enter or correct in QuickBooks.
 */

type StatusKey =
  | "balanced"
  | "money_no_gift"
  | "not_booked"
  | "no_money"
  | "out_of_balance"
  | "not_fundraising"
  | "off_books";

export const STATUS_INFO: Array<{ key: StatusKey; label: string; help: string; needsWork: boolean }> = [
  { key: "money_no_gift", label: "Money, no gift", help: "Money arrived but no CRM gift explains it.", needsWork: true },
  { key: "not_booked", label: "Not booked", help: "Money and gift line up, but QuickBooks hasn't recorded it.", needsWork: true },
  { key: "no_money", label: "No money", help: "A gift or QuickBooks record with no deposit behind it.", needsWork: true },
  { key: "out_of_balance", label: "Out of balance", help: "The pieces are there but the amounts don't agree.", needsWork: true },
  { key: "balanced", label: "Balanced", help: "Bank, QuickBooks and gifts agree.", needsWork: false },
  { key: "not_fundraising", label: "Not fundraising", help: "Money that correctly sits outside fundraising.", needsWork: false },
  { key: "off_books", label: "Off books", help: "Gifts paid directly to schools or fiscal sponsors.", needsWork: false },
];

const FLAG_LABELS: Record<string, string> = {
  not_booked: "Not booked",
  coding_mismatch: "Coding mismatch",
  needs_review: "Needs review",
};

type StatusResponse = {
  statuses?: Record<string, { count: number; bankTotal: number }>;
  totalGroups?: number;
};

type Member = {
  sourceType: string;
  sourceId: string;
  amount: number;
  occurredOn: string | null;
  label: string | null;
};

type GroupSummary = {
  id: string;
  implicit: boolean;
  note: string | null;
  status: string;
  flags: string[];
  bankDifference: number;
  members: Member[];
};

type GapsResponse = { items?: GroupSummary[]; total?: number; page?: number; limit?: number };

type Todo = {
  id: string;
  group_id: string;
  kind: string;
  instructions: Record<string, unknown> | null;
  created_at: string;
  group: GroupSummary;
};

const SOURCE_LABELS: Record<string, string> = {
  bank_transaction: "Bank",
  qbo_record: "QuickBooks",
  stripe_payout: "Stripe payout",
  stripe_charge: "Stripe charge",
  gift: "Gift",
};

function groupDate(group: GroupSummary): string | null {
  const dates = group.members.map((m) => m.occurredOn).filter((d): d is string => !!d).sort();
  return dates[0] ?? null;
}

function sumBy(group: GroupSummary, sourceType: string): number {
  return group.members.filter((m) => m.sourceType === sourceType).reduce((sum, m) => sum + m.amount, 0);
}

function GroupMembers({ group }: { group: GroupSummary }) {
  return (
    <ul className="space-y-0.5 text-sm">
      {group.members.map((member) => (
        <li key={`${member.sourceType}:${member.sourceId}`}>
          <span className="text-muted-foreground">{SOURCE_LABELS[member.sourceType] ?? member.sourceType}:</span>{" "}
          {member.label ?? member.sourceId} · {formatCurrency(member.amount, { cents: true })}
        </li>
      ))}
    </ul>
  );
}

export function GapsTable({ status, from, to }: { status: string; from: string; to: string }) {
  const [page, setPage] = useState(1);
  const params = { status, page, limit: 50, ...(from ? { from } : {}), ...(to ? { to } : {}) };
  const { data, isLoading } = useListReconciliationMatchGaps(params);
  const gaps = (data ?? {}) as GapsResponse;
  const items = gaps.items ?? [];
  const total = gaps.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / 50));

  if (isLoading) return <Skeleton className="h-40 w-full" />;
  if (items.length === 0) return <p className="text-sm text-muted-foreground">Nothing in this status.</p>;

  return (
    <div className="space-y-3">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="w-28">Date</TableHead>
            <TableHead>Records</TableHead>
            <TableHead className="text-right">Bank</TableHead>
            <TableHead className="text-right">Gifts</TableHead>
            <TableHead className="text-right">QuickBooks</TableHead>
            <TableHead className="text-right">Bank difference</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {items.map((group) => (
            <TableRow key={group.id}>
              <TableCell className="align-top">{formatDate(groupDate(group))}</TableCell>
              <TableCell className="align-top">
                <GroupMembers group={group} />
                {group.flags.length > 0 ? (
                  <div className="mt-1 flex flex-wrap gap-1">
                    {group.flags.map((flag) => (
                      <Badge key={flag} variant="outline">{FLAG_LABELS[flag] ?? flag}</Badge>
                    ))}
                  </div>
                ) : null}
                {group.note ? <p className="mt-1 text-xs text-muted-foreground">{group.note}</p> : null}
              </TableCell>
              <TableCell className="text-right align-top">{formatCurrency(sumBy(group, "bank_transaction"), { cents: true })}</TableCell>
              <TableCell className="text-right align-top">{formatCurrency(sumBy(group, "gift"), { cents: true })}</TableCell>
              <TableCell className="text-right align-top">{formatCurrency(sumBy(group, "qbo_record"), { cents: true })}</TableCell>
              <TableCell className="text-right align-top">{formatCurrency(group.bankDifference, { cents: true })}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {pages > 1 ? (
        <div className="flex items-center gap-2 text-sm">
          <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</Button>
          <span>Page {page} of {pages} ({total.toLocaleString()} groups)</span>
          <Button variant="outline" size="sm" disabled={page >= pages} onClick={() => setPage(page + 1)}>Next</Button>
        </div>
      ) : null}
    </div>
  );
}

function StatusReport() {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [selected, setSelected] = useState<StatusKey | null>(null);
  const params = { ...(from ? { from } : {}), ...(to ? { to } : {}) };
  const { data, isLoading } = useGetReconciliationMatchStatus(params);
  const report = (data ?? {}) as StatusResponse;
  const statuses = report.statuses ?? {};

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <label className="text-sm">
          <span className="mb-1 block text-muted-foreground">From</span>
          <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="w-40" />
        </label>
        <label className="text-sm">
          <span className="mb-1 block text-muted-foreground">To</span>
          <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} className="w-40" />
        </label>
        {(from || to) ? (
          <Button variant="ghost" size="sm" onClick={() => { setFrom(""); setTo(""); }}>Clear dates</Button>
        ) : null}
        <p className="text-sm text-muted-foreground">
          {isLoading ? "Loading…" : `${(report.totalGroups ?? 0).toLocaleString()} match groups`}
        </p>
      </div>

      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Status</TableHead>
            <TableHead className="text-right">Groups</TableHead>
            <TableHead className="text-right">Bank total</TableHead>
            <TableHead />
          </TableRow>
        </TableHeader>
        <TableBody>
          {STATUS_INFO.map((info) => {
            const row = statuses[info.key] ?? { count: 0, bankTotal: 0 };
            return (
              <TableRow key={info.key} data-state={selected === info.key ? "selected" : undefined}>
                <TableCell>
                  <div className="font-medium">
                    {info.label}
                    {info.needsWork && row.count > 0 ? <Badge variant="secondary" className="ml-2">Needs work</Badge> : null}
                  </div>
                  <div className="text-xs text-muted-foreground">{info.help}</div>
                </TableCell>
                <TableCell className="text-right">{isLoading ? "…" : row.count.toLocaleString()}</TableCell>
                <TableCell className="text-right">{isLoading ? "…" : formatCurrency(row.bankTotal)}</TableCell>
                <TableCell className="text-right">
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={row.count === 0}
                    onClick={() => setSelected(selected === info.key ? null : info.key)}
                  >
                    {selected === info.key ? "Hide" : "Show"}
                  </Button>
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>

      {selected ? (
        <div className="space-y-2">
          <h2 className="text-lg font-semibold">{STATUS_INFO.find((s) => s.key === selected)?.label}</h2>
          <GapsTable key={`${selected}|${from}|${to}`} status={selected} from={from} to={to} />
        </div>
      ) : null}
    </div>
  );
}

function instructionLines(instructions: Record<string, unknown> | null): Array<[string, string]> {
  if (!instructions) return [];
  return Object.entries(instructions)
    .filter(([, value]) => value !== null && value !== undefined && value !== "")
    .map(([key, value]) => [key, typeof value === "object" ? JSON.stringify(value) : String(value)]);
}

function TodoCloser({ todo, onClosed }: { todo: Todo; onClosed: () => void }) {
  const { toast } = useToast();
  const [mode, setMode] = useState<"entered" | "dismissed" | null>(null);
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);

  async function save() {
    if (!mode || !note.trim()) return;
    setSaving(true);
    try {
      const prefix = mode === "entered" ? "Entered in QuickBooks" : "Dismissed";
      await dismissReconciliationMatchQboTodo(todo.id, {
        body: JSON.stringify({ dismissReason: `${prefix}: ${note.trim()}` }),
        headers: { "content-type": "application/json" },
      });
      toast({ title: mode === "entered" ? "Marked as entered" : "Dismissed" });
      onClosed();
    } catch (error) {
      toast({ title: "Couldn't close this to-do", description: error instanceof Error ? error.message : String(error), variant: "destructive" });
    } finally {
      setSaving(false);
    }
  }

  if (!mode) {
    return (
      <div className="flex gap-2">
        <Button size="sm" onClick={() => setMode("entered")}>Entered in QuickBooks</Button>
        <Button size="sm" variant="outline" onClick={() => setMode("dismissed")}>Dismiss</Button>
      </div>
    );
  }
  return (
    <div className="space-y-2">
      <Textarea
        value={note}
        onChange={(e) => setNote(e.target.value)}
        placeholder={mode === "entered" ? "QuickBooks reference (e.g. JE or deposit number)" : "Why QuickBooks shouldn't change"}
        rows={2}
      />
      <div className="flex gap-2">
        <Button size="sm" disabled={saving || !note.trim()} onClick={save}>Save</Button>
        <Button size="sm" variant="ghost" onClick={() => { setMode(null); setNote(""); }}>Cancel</Button>
      </div>
    </div>
  );
}

function QboTodos({ canClose }: { canClose: boolean }) {
  const queryClient = useQueryClient();
  const { data, isLoading } = useListReconciliationMatchQboTodo();
  const items = ((data ?? {}) as { items?: Todo[] }).items ?? [];
  const refresh = () => queryClient.invalidateQueries({ queryKey: getListReconciliationMatchQboTodoQueryKey() });

  if (isLoading) return <Skeleton className="h-40 w-full" />;
  return (
    <div className="space-y-3">
      <p className="max-w-3xl text-sm text-muted-foreground">
        Changes the reconciliation work says QuickBooks may need. Finance decides whether to make each one in
        QuickBooks, then marks it entered or dismisses it here. {canClose ? "" : "Only Finance and admins can close items."}
      </p>
      {items.length === 0 ? (
        <p className="text-sm text-muted-foreground">No open QuickBooks to-dos.</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-28">Added</TableHead>
              <TableHead className="w-24">Kind</TableHead>
              <TableHead>What to do</TableHead>
              <TableHead>Records</TableHead>
              {canClose ? <TableHead className="w-72" /> : null}
            </TableRow>
          </TableHeader>
          <TableBody>
            {items.map((todo) => (
              <TableRow key={todo.id}>
                <TableCell className="align-top">{formatDate(todo.created_at)}</TableCell>
                <TableCell className="align-top">
                  <Badge variant="outline">{todo.kind === "enter" ? "Enter" : "Correct"}</Badge>
                </TableCell>
                <TableCell className="align-top">
                  <dl className="space-y-0.5 text-sm">
                    {instructionLines(todo.instructions).map(([key, value]) => (
                      <div key={key}>
                        <dt className="inline text-muted-foreground">{key}: </dt>
                        <dd className="inline">{value}</dd>
                      </div>
                    ))}
                  </dl>
                </TableCell>
                <TableCell className="align-top">
                  <GroupMembers group={todo.group} />
                </TableCell>
                {canClose ? (
                  <TableCell className="align-top">
                    <TodoCloser todo={todo} onClosed={refresh} />
                  </TableCell>
                ) : null}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  );
}

export default function ReconciliationPage() {
  const role = useGetCurrentUser().data?.role;
  const canClose = role === "finance" || role === "admin";
  const initialTab = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("tab") === "qbo"
    ? "qbo" : "status";

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-3xl font-serif font-bold text-foreground">Reconciliation</h1>
        <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
          Where bank deposits, QuickBooks records, Stripe payouts and CRM gifts stand. To work through gaps,
          open Claude with the CRM connector and ask it to start a reconciliation session. Until gifts can be
          created from Claude, record a new gift in the{" "}
          <a href="/reconciliation/deposits" className="underline">previous workbench</a>.
        </p>
      </div>
      <Tabs defaultValue={initialTab}>
        <TabsList>
          <TabsTrigger value="status">Status</TabsTrigger>
          <TabsTrigger value="qbo">QuickBooks to-dos</TabsTrigger>
        </TabsList>
        <TabsContent value="status" className="pt-3">
          <StatusReport />
        </TabsContent>
        <TabsContent value="qbo" className="pt-3">
          <QboTodos canClose={canClose} />
        </TabsContent>
      </Tabs>
    </div>
  );
}
