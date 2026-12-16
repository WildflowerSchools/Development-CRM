import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useToast } from "@/hooks/use-toast";

type Conversion = { file: string; missingHeader: boolean; noTransaction: boolean; applied: unknown; waitingOn: string[] };
type State = { conversions: Conversion[]; runs: Array<{ id: string; file_name: string; status: string; started_at: string }> };

async function request(path: string, init?: RequestInit) {
  const response = await fetch(`/api${path}`, { credentials: "include", headers: { "content-type": "application/json" }, ...init });
  if (!response.ok) throw new Error((await response.json().catch(() => null))?.error ?? "Request failed");
  return response.json();
}
export default function DataConversionsPage() {
  const { toast } = useToast();
  const client = useQueryClient();
  const state = useQuery({ queryKey: ["data-conversions"], queryFn: () => request("/admin/data-conversions") as Promise<State> });
  const run = async (file: string, action: "dry-run" | "run" | "mark-applied") => {
    try {
      if (action === "run" && !window.confirm(`Run ${file}? This applies a database data conversion.`)) return;
      const body = action === "mark-applied" ? JSON.stringify({ note: window.prompt("Why was this applied by hand?") ?? "" }) : undefined;
      await request(`/admin/data-conversions/${encodeURIComponent(file)}/${action}`, { method: "POST", body });
      await client.invalidateQueries({ queryKey: ["data-conversions"] });
      toast({ title: action === "dry-run" ? "Dry run rolled back" : "Conversion recorded" });
    } catch (error) { toast({ title: "Conversion failed", description: error instanceof Error ? error.message : String(error), variant: "destructive" }); }
  };
  if (state.isLoading) return <p className="text-sm text-muted-foreground">Loading data conversions…</p>;
  if (state.isError) return <p role="alert">Only admins can manage data conversions.</p>;
  return <div className="space-y-5">
    <Card><CardHeader><CardTitle>Data conversions</CardTitle><CardDescription>Schema files apply at API startup. Data files only run here after review; dry runs always roll back.</CardDescription></CardHeader><CardContent className="space-y-3">
      {state.data?.conversions.map((conversion) => <div key={conversion.file} className="rounded border p-3 text-sm">
        <div className="font-medium">{conversion.file}</div>
        {conversion.missingHeader ? <p className="text-amber-700">Missing migration header; treated as data.</p> : null}
        {conversion.waitingOn.length ? <p className="text-amber-700">Waiting on: {conversion.waitingOn.join(", ")}</p> : null}
        {conversion.applied ? <p className="text-muted-foreground">Already journaled.</p> : <div className="mt-2 flex gap-2">
          {!conversion.noTransaction && <Button size="sm" variant="outline" onClick={() => void run(conversion.file, "dry-run")}>Dry run</Button>}
          <Button size="sm" onClick={() => void run(conversion.file, "run")}>Run</Button>
          <Button size="sm" variant="ghost" onClick={() => void run(conversion.file, "mark-applied")}>Mark applied by hand</Button>
        </div>}
      </div>)}
    </CardContent></Card>
    <Card><CardHeader><CardTitle>Run history</CardTitle></CardHeader><CardContent>{state.data?.runs.length ? <ul className="space-y-1 text-sm">{state.data.runs.map((run) => <li key={run.id}>{run.file_name} — {run.status} — {new Date(run.started_at).toLocaleString()}</li>)}</ul> : <p className="text-sm text-muted-foreground">No conversion runs yet.</p>}</CardContent></Card>
  </div>;
}
