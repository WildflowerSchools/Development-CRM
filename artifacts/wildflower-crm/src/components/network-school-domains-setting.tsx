import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  useGetNetworkSchoolEmailDomains, useUpdateNetworkSchoolEmailDomains,
  getGetNetworkSchoolEmailDomainsQueryKey,
} from "@workspace/api-client-react";
import { Button } from "./ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "./ui/card";
import { Label } from "./ui/label";

export function NetworkSchoolDomainsSetting() {
  const cache = useQueryClient();
  const query = useGetNetworkSchoolEmailDomains({
    query: { queryKey: getGetNetworkSchoolEmailDomainsQueryKey(), staleTime: 30_000 },
  });
  const mutation = useUpdateNetworkSchoolEmailDomains();
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState("");
  const save = async () => {
    setError("");
    try {
      const domains = (draft ?? "").split("\n").map(value => value.trim()).filter(Boolean);
      const saved = await mutation.mutateAsync({ data: { domains } });
      cache.setQueryData(getGetNetworkSchoolEmailDomainsQueryKey(), saved);
      // Eligibility changes immediately; refresh cached calendar/dashboard data.
      await cache.invalidateQueries({
        predicate: entry => entry.queryKey.some(key => typeof key === "string" &&
          /^\/api\/(calendar-events|meetings|meeting-notes|dashboard|trip-plans)(\/|\?|$)/.test(key)),
      });
      await cache.invalidateQueries({ queryKey: getGetNetworkSchoolEmailDomainsQueryKey() });
      setDraft(null);
    } catch {
      setError("Could not save school domains. Use one bare domain per line (no @, URLs or wildcards) and try again.");
    }
  };
  return <Card>
    <CardHeader>
      <CardTitle>Network school email domains</CardTitle>
      <CardDescription>
        CRM people with any email on these domains still appear in meeting names,
        but do not qualify a meeting on their own. This list does not affect email sync
        or internal staff domains. Changes reversibly archive or restore meetings
        by rule; staff-restored meetings stay restored.
      </CardDescription>
    </CardHeader>
    <CardContent className="space-y-3">
      {query.isLoading ? <p>Loading school domains…</p> : query.isError ?
        <div role="alert">Could not load school domains. <Button variant="outline" size="sm" onClick={() => void query.refetch()}>Retry</Button></div> :
        draft !== null ? <>
          <Label htmlFor="network-school-domains">Domains (one per line)</Label>
          <textarea id="network-school-domains" value={draft}
            className="w-full rounded-md border border-input bg-background p-2 text-sm font-mono min-h-[160px]"
            disabled={mutation.isPending} onChange={event => setDraft(event.target.value)} />
          <p className="text-sm text-muted-foreground">Exact domain after @, case-insensitive. Remove a line to remove a domain; an empty list is allowed.</p>
          <div className="flex gap-2">
            <Button size="sm" disabled={mutation.isPending} onClick={() => void save()}>{mutation.isPending ? "Saving…" : "Save school domains"}</Button>
            <Button size="sm" variant="outline" disabled={mutation.isPending} onClick={() => { setDraft(null); setError(""); }}>Cancel</Button>
          </div>
        </> : <>
          <p className="text-sm">{query.data?.domains.length ?? 0} configured domains</p>
          {query.data?.domains.length ? <ul aria-label="Configured school domains" className="max-h-48 overflow-y-auto text-sm font-mono">
            {query.data.domains.map(domain => <li key={domain}>{domain}</li>)}
          </ul> : <p className="text-sm text-muted-foreground">None configured. Run the reviewed seed once after Publish, or add domains here.</p>}
          <Button size="sm" variant="outline" onClick={() => { setDraft((query.data?.domains ?? []).join("\n")); setError(""); }}>Edit school domains</Button>
        </>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </CardContent>
  </Card>;
}
