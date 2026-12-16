import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  getListDataConversionsQueryKey,
  useApplyWaitingSchemaMigrations,
  useDryRunDataConversion,
  useGetDataConversionRun,
  useListDataConversions,
  useMarkDataConversionApplied,
  useRunDataConversion,
  type DataConversion,
  type DataConversionResultSet,
} from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useToast } from "@/hooks/use-toast";

function errorText(error: unknown): string {
  const data = (error as { data?: { error?: unknown } } | null)?.data;
  if (data && typeof data.error === "string") return data.error;
  return error instanceof Error ? error.message : String(error);
}

function ResultSetTable({ set, index }: { set: DataConversionResultSet; index: number }) {
  return (
    <div className="space-y-1">
      <div className="text-xs font-medium text-muted-foreground">
        Result set {index + 1} · {set.rows.length} row{set.rows.length === 1 ? "" : "s"}
        {set.truncated ? " (truncated at 5,000)" : ""}
      </div>
      <div className="max-h-80 overflow-auto rounded border">
        <table className="w-full text-xs">
          <thead className="sticky top-0 bg-muted">
            <tr>{set.columns.map((column) => <th key={column} className="px-2 py-1 text-left font-medium">{column}</th>)}</tr>
          </thead>
          <tbody>
            {set.rows.map((row, rowIndex) => (
              <tr key={rowIndex} className="border-t">
                {set.columns.map((column) => {
                  const value = (row as Record<string, unknown>)[column];
                  return <td key={column} className="px-2 py-1 align-top">{value === null || value === undefined ? "—" : typeof value === "object" ? JSON.stringify(value) : String(value)}</td>;
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function RunDetail({ id, onClose }: { id: string; onClose: () => void }) {
  const run = useGetDataConversionRun(id);
  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-4">
        <div>
          <CardTitle className="text-base">{run.data?.file_name ?? "Run"}</CardTitle>
          {run.data ? (
            <CardDescription>
              {run.data.mode === "dry_run" ? "Dry run" : "Run"} · {run.data.status.replace("_", " ")} ·{" "}
              {new Date(run.data.started_at).toLocaleString()}
            </CardDescription>
          ) : null}
        </div>
        <Button size="sm" variant="ghost" onClick={onClose}>Close</Button>
      </CardHeader>
      <CardContent className="space-y-4">
        {run.isLoading ? <p className="text-sm text-muted-foreground">Loading run…</p> : null}
        {run.isError ? <p role="alert" className="text-sm text-destructive">{errorText(run.error)}</p> : null}
        {run.data?.error ? <p className="whitespace-pre-wrap text-sm text-destructive">{run.data.error}</p> : null}
        {run.data && run.data.results.length === 0 && !run.data.error ? (
          <p className="text-sm text-muted-foreground">This run printed no result sets.</p>
        ) : null}
        {run.data?.results.map((set, index) => <ResultSetTable key={index} set={set} index={index} />)}
      </CardContent>
    </Card>
  );
}

function ConversionCard({ conversion, busy, onAction }: {
  conversion: DataConversion;
  busy: boolean;
  onAction: (file: string, action: "dry-run" | "run" | "mark-applied") => void;
}) {
  const blocked = conversion.waitingOn.length > 0 || conversion.transactionControl;
  return (
    <div className="space-y-2 rounded border p-3 text-sm">
      <div className="font-medium">{conversion.file}</div>
      {conversion.missingHeader ? <p className="text-amber-700">No migration header, so it is treated as a data conversion and never runs on its own.</p> : null}
      {conversion.noTransaction ? <p className="text-amber-700">Runs without a transaction, so it can't be dry-run and a failure part-way through is not undone.</p> : null}
      {conversion.transactionControl ? <p className="text-destructive">This file has its own BEGIN/COMMIT. Remove them before running it here.</p> : null}
      {conversion.waitingOn.length ? <p className="text-amber-700">Run these first: {conversion.waitingOn.join(", ")}</p> : null}
      {conversion.blocks.length ? <p className="text-muted-foreground">Schema waiting on this: {conversion.blocks.join(", ")}</p> : null}
      {conversion.runbook ? (
        <details className="rounded bg-muted/50 p-2">
          <summary className="cursor-pointer text-xs font-medium">{conversion.runbook.name}</summary>
          <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap text-xs">{conversion.runbook.text}</pre>
        </details>
      ) : null}
      <div className="flex flex-wrap gap-2 pt-1">
        {!conversion.noTransaction ? (
          <Button size="sm" variant="outline" disabled={busy || blocked} onClick={() => onAction(conversion.file, "dry-run")}>Dry run</Button>
        ) : null}
        <Button size="sm" disabled={busy || blocked} onClick={() => onAction(conversion.file, "run")}>Run</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => onAction(conversion.file, "mark-applied")}>Mark applied by hand</Button>
      </div>
    </div>
  );
}

export default function DataConversionsPage() {
  const { toast } = useToast();
  const client = useQueryClient();
  const [openRun, setOpenRun] = useState<string | null>(null);
  const state = useListDataConversions();
  const dryRun = useDryRunDataConversion();
  const run = useRunDataConversion();
  const markApplied = useMarkDataConversionApplied();
  const applyWaiting = useApplyWaitingSchemaMigrations();
  const busy = dryRun.isPending || run.isPending || markApplied.isPending || applyWaiting.isPending;
  const refresh = () => client.invalidateQueries({ queryKey: getListDataConversionsQueryKey() });

  const onAction = async (file: string, action: "dry-run" | "run" | "mark-applied") => {
    try {
      if (action === "dry-run") {
        const { id } = await dryRun.mutateAsync({ file });
        setOpenRun(id);
        toast({ title: "Dry run rolled back", description: "Its result sets are shown below." });
      } else if (action === "run") {
        if (!window.confirm(`Run ${file} on this database? It commits its changes.`)) return;
        const { id } = await run.mutateAsync({ file });
        setOpenRun(id);
        toast({ title: "Conversion applied" });
      } else {
        const note = window.prompt(`Why is ${file} already applied? (recorded with your name)`)?.trim();
        if (!note) return;
        await markApplied.mutateAsync({ file, data: { note } });
        toast({ title: "Recorded as applied by hand" });
      }
    } catch (error) {
      toast({ title: "Conversion failed", description: errorText(error), variant: "destructive" });
    } finally {
      await refresh();
    }
  };

  const onApplyWaiting = async () => {
    try {
      const result = await applyWaiting.mutateAsync();
      toast({ title: result.applied.length ? `Applied ${result.applied.join(", ")}` : "No schema files were ready" });
    } catch (error) {
      toast({ title: "Schema apply failed", description: errorText(error), variant: "destructive" });
    } finally {
      await refresh();
    }
  };

  if (state.isLoading) return <p className="text-sm text-muted-foreground">Loading data conversions…</p>;
  if (state.isError) return <p role="alert">Only admins can manage data conversions.</p>;
  const data = state.data;
  return (
    <div className="space-y-5">
      <Card>
        <CardHeader>
          <CardTitle>Data conversions</CardTitle>
          <CardDescription>
            Schema files apply on their own when the app starts. Data files only run from here. Dry runs always roll back and keep what the file printed.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {data?.conversions.length ? data.conversions.map((conversion) => (
            <ConversionCard key={conversion.file} conversion={conversion} busy={busy} onAction={(f, a) => void onAction(f, a)} />
          )) : <p className="text-sm text-muted-foreground">No data conversions are waiting.</p>}
        </CardContent>
      </Card>

      {data && (data.waitingSchema.length > 0 || data.pendingSchema.length > 0) ? (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Schema files not yet applied</CardTitle>
            <CardDescription>These apply at the next start, or now with the button once nothing blocks them.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-2 text-sm">
            {data.waitingSchema.map((w) => <div key={w.file}>{w.file} <span className="text-amber-700">waiting on {w.waitingOn.join(", ")}</span></div>)}
            {data.pendingSchema.map((file) => <div key={file}>{file} <span className="text-muted-foreground">ready</span></div>)}
            <Button size="sm" variant="outline" disabled={busy || data.pendingSchema.length === 0} onClick={() => void onApplyWaiting()}>
              Apply waiting schema now
            </Button>
          </CardContent>
        </Card>
      ) : null}

      {openRun ? <RunDetail id={openRun} onClose={() => setOpenRun(null)} /> : null}

      <Card>
        <CardHeader><CardTitle className="text-base">Run history</CardTitle></CardHeader>
        <CardContent>
          {data?.runs.length ? (
            <ul className="space-y-1 text-sm">
              {data.runs.map((r) => (
                <li key={r.id}>
                  <button type="button" className="text-left underline-offset-2 hover:underline" onClick={() => setOpenRun(r.id)}>
                    {r.file_name} · {r.mode === "dry_run" ? "dry run" : "run"} · {r.status.replace("_", " ")} · {new Date(r.started_at).toLocaleString()}
                  </button>
                </li>
              ))}
            </ul>
          ) : <p className="text-sm text-muted-foreground">No conversion runs yet.</p>}
        </CardContent>
      </Card>
    </div>
  );
}
