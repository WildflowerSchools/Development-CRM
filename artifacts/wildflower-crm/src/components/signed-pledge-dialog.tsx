import { useEffect, useMemo, useState } from "react";
import { Check, Plus, Repeat, Trash2, X } from "lucide-react";
import {
  useListEntities,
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
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { FileUploadField } from "@/components/grant-letter-upload";
import { formatCurrency } from "@/lib/format";

export interface SignedPledgeAllocationDraft {
  key: string;
  id?: string;
  amount: string;
  /** The fund (entity) the money goes to; required before submitting. */
  entityId?: string;
  description: string;
  conditional: boolean;
  conditionText: string;
}

export interface SignedPledgePaymentDraft {
  key: string;
  id?: string;
  expectedDate: string;
  amount: string;
}

export interface SignedPledgeDocument {
  url: string;
  filename: string;
}

export interface SignedPledgeSuggestions {
  pledgeAmount?: string;
  signedDate?: string;
  allocations?: Array<Omit<SignedPledgeAllocationDraft, "key">>;
  payments?: Array<Omit<SignedPledgePaymentDraft, "key">>;
}

export interface SignedPledgeSubmission {
  document: SignedPledgeDocument;
  pledgeAmount: string;
  signedDate: string;
  allocations: Array<Omit<SignedPledgeAllocationDraft, "key">>;
  payments: Array<Omit<SignedPledgePaymentDraft, "key">>;
}

export interface SignedPledgeDialogProps {
  opp: OpportunityOrPledgeDetail;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: (submission: SignedPledgeSubmission) => unknown | Promise<unknown>;
  /** Fired after the document upload completes; the parent may run analysis. */
  onDocumentUploaded?: (doc: SignedPledgeDocument) => void;
  /** Analysis suggestions from the parent; applied when the reference changes. */
  suggestions?: SignedPledgeSuggestions | null;
  /** Fired whenever suggestions are applied into the form. */
  onSuggestionsApplied?: (s: SignedPledgeSuggestions) => void;
  analyzing?: boolean;
  serverError?: string | null;
}

let keySeq = 0;
const nextKey = () => `k${++keySeq}`;
const num = (s: string) => {
  const n = Number(String(s).replace(/[,$\s]/g, ""));
  return Number.isFinite(n) ? n : NaN;
};
const cents = (n: number) => Math.round(n * 100);
const RETIRED_ALLOCATION_STATUSES = new Set([
  "abandoned",
  "superseded",
  "superseded_by_pledge",
  "superseded_by_gift",
]);

function addMonths(iso: string, months: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  const target = new Date(Date.UTC(y!, m! - 1 + months, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d!, last));
  return target.toISOString().slice(0, 10);
}

function Check_({ ok, label, testId }: { ok: boolean; label: string; testId: string }) {
  return (
    <li
      className={`flex items-start gap-1.5 text-xs ${ok ? "text-primary" : "text-muted-foreground"}`}
      data-testid={testId}
      data-ok={ok}
    >
      {ok ? <Check className="mt-0.5 h-3.5 w-3.5 shrink-0" /> : <X className="mt-0.5 h-3.5 w-3.5 shrink-0 text-destructive" />}
      <span>{label}</span>
    </li>
  );
}

export function SignedPledgeDialog({
  opp,
  open,
  onOpenChange,
  onSubmit,
  onDocumentUploaded,
  suggestions,
  onSuggestionsApplied,
  analyzing,
  serverError,
}: SignedPledgeDialogProps) {
  const entitiesQ = useListEntities();
  const [doc, setDoc] = useState<SignedPledgeDocument | null>(null);
  const [amount, setAmount] = useState("");
  const [signedDate, setSignedDate] = useState("");
  const [allocations, setAllocations] = useState<SignedPledgeAllocationDraft[]>([]);
  const [payments, setPayments] = useState<SignedPledgePaymentDraft[]>([]);
  const [repeatInterval, setRepeatInterval] = useState("none");
  const [repeatCount, setRepeatCount] = useState("4");
  const [submitting, setSubmitting] = useState(false);

  const activeAllocations = useMemo(
    () =>
      (opp.allocations ?? []).filter(
        (allocation) =>
          !allocation.status ||
          !RETIRED_ALLOCATION_STATUSES.has(allocation.status),
      ),
    [opp.allocations],
  );
  const existingPayments = opp.expectedPayments ?? [];
  const originalAllocationIds = useMemo(
    () => new Set(activeAllocations.map((allocation) => allocation.id)),
    [activeAllocations],
  );
  const originalPaymentIds = useMemo(
    () => new Set(existingPayments.map((payment) => payment.id)),
    [existingPayments],
  );

  useEffect(() => {
    if (!open) return;
    const start = opp.awardedAmount ?? opp.askAmount ?? "";
    setDoc(null);
    setAmount(start);
    setSignedDate(new Date().toISOString().slice(0, 10));
    setAllocations(
      activeAllocations.length
        ? activeAllocations.map((allocation) => ({
            key: nextKey(),
            id: allocation.id,
            amount: allocation.subAmount ?? "",
            entityId: allocation.entityId ?? undefined,
            description: allocation.notes ?? "",
            conditional:
              allocation.conditional != null &&
              allocation.conditional !== "unconditional",
            conditionText: allocation.conditions ?? "",
          }))
        : [
            {
              key: nextKey(),
              amount: start,
              description: "",
              conditional: false,
              conditionText: "",
            },
          ],
    );
    setPayments(
      existingPayments.map((payment) => ({
        key: nextKey(),
        id: payment.id,
        expectedDate: payment.expectedDate,
        amount: payment.amount ?? "",
      })),
    );
    setRepeatInterval("none");
    setRepeatCount("4");
  }, [
    open,
    opp.id,
    opp.awardedAmount,
    opp.askAmount,
    activeAllocations,
    existingPayments,
  ]);

  useEffect(() => {
    if (!suggestions) return;
    if (suggestions.pledgeAmount) setAmount(suggestions.pledgeAmount);
    if (suggestions.signedDate) setSignedDate(suggestions.signedDate);
    if (!originalAllocationIds.size && suggestions.allocations?.length)
      setAllocations(suggestions.allocations.map((a) => ({ ...a, key: nextKey() })));
    if (!originalPaymentIds.size && suggestions.payments?.length)
      setPayments(suggestions.payments.map((p) => ({ ...p, key: nextKey() })));
    onSuggestionsApplied?.(suggestions);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [suggestions, originalAllocationIds.size, originalPaymentIds.size]);

  const fixed = opp.disbursementModel !== "cost_reimbursement";
  const total = num(amount);

  const v = useMemo(() => {
    const amountOk = Number.isFinite(total) && total > 0;
    const allocSum = allocations.reduce((s, a) => s + (num(a.amount) || 0), 0);
    const allocAmountsOk = allocations.length > 0 && allocations.every((a) => num(a.amount) > 0);
    const allocTotalOk = amountOk && allocAmountsOk && cents(allocSum) === cents(total);
    const condOk = allocations.every((a) => !a.conditional || a.conditionText.trim().length > 0);
    const fundOk = allocations.every((a) => !!a.entityId);
    const paySum = payments.reduce((s, p) => s + (num(p.amount) || 0), 0);
    const payPositiveOk = payments.every((p) => !!p.expectedDate && num(p.amount) > 0);
    const scheduleOk = !fixed || (amountOk && payments.length > 0 && cents(paySum) === cents(total));
    return {
      docOk: !!doc,
      amountOk,
      dateOk: !!signedDate,
      allocSum,
      allocTotalOk,
      condOk,
      fundOk,
      paySum,
      payPositiveOk,
      scheduleOk,
    };
  }, [allocations, payments, total, doc, signedDate, fixed]);

  const ready =
    v.docOk && v.amountOk && v.dateOk && v.allocTotalOk && v.fundOk && v.condOk && v.payPositiveOk && v.scheduleOk;

  const patchAlloc = (key: string, p: Partial<SignedPledgeAllocationDraft>) =>
    setAllocations((xs) => xs.map((a) => (a.key === key ? { ...a, ...p } : a)));
  const patchPay = (key: string, p: Partial<SignedPledgePaymentDraft>) =>
    setPayments((xs) => xs.map((r) => (r.key === key ? { ...r, ...p } : r)));

  const count = Number(repeatCount);
  const repeatValid = Number.isInteger(count) && count >= 2 && count <= 100;
  const first = payments[0];

  const applyRepeat = () => {
    if (!first?.expectedDate || repeatInterval === "none" || !repeatValid) return;
    const step = Number(repeatInterval);
    const rows: SignedPledgePaymentDraft[] = [];
    for (let i = 0; i < count; i++)
      rows.push({
        key: nextKey(),
        id: payments[i]?.id,
        expectedDate: addMonths(first.expectedDate, step * i),
        amount: first.amount,
      });
    setPayments(rows);
  };

  const splitEvenly = () => {
    if (!v.amountOk || payments.length === 0) return;
    const totalC = cents(total);
    const base = Math.floor(totalC / payments.length);
    const rem = totalC - base * payments.length;
    setPayments((xs) =>
      xs.map((r, i) => ({ ...r, amount: ((base + (i === xs.length - 1 ? rem : 0)) / 100).toFixed(2) })),
    );
  };

  const submit = async () => {
    if (!ready || !doc) return;
    setSubmitting(true);
    try {
      await onSubmit({
        document: doc,
        pledgeAmount: amount.trim(),
        signedDate,
        allocations: allocations.map(({ key: _k, ...a }) => ({
          ...a,
          description: a.description.trim(),
          conditionText: a.conditional ? a.conditionText.trim() : "",
        })),
        payments: payments.map(({ key: _k, ...p }) => p),
      });
    } finally {
      setSubmitting(false);
    }
  };

  const allocDiff = Number.isFinite(total) ? total - v.allocSum : NaN;
  const payDiff = Number.isFinite(total) ? total - v.paySum : NaN;
  const omittedExistingAllocations = [...originalAllocationIds].some(
    (id) => !allocations.some((allocation) => allocation.id === id),
  );
  const omittedExistingPayments = [...originalPaymentIds].some(
    (id) => !payments.some((payment) => payment.id === id),
  );

  return (
    <Dialog open={open} onOpenChange={(n) => !submitting && onOpenChange(n)}>
      <DialogContent className="sm:max-w-3xl max-h-[90dvh] overflow-y-auto" data-testid="dialog-signed-pledge">
        <DialogHeader>
          <DialogTitle className="font-serif text-xl">Record signed agreement</DialogTitle>
          <DialogDescription>
            Attach the signed agreement (grant letter), then confirm the amount, allocations, and expected payments.
            {fixed ? " Fixed commitments need a full payment schedule." : " Cost-reimbursement pledges may leave the schedule empty."}
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-5 md:grid-cols-[1fr_13rem]">
          <div className="space-y-5 min-w-0">
            <section className="space-y-1.5">
              <Label>Signed agreement (grant letter)</Label>
              <FileUploadField
                url={doc?.url ?? null}
                filename={doc?.filename ?? null}
                onUploaded={(next) => {
                  setDoc(next);
                  onDocumentUploaded?.(next);
                }}
                onCleared={() => setDoc(null)}
                disabled={submitting}
                uploadLabel="Upload signed agreement"
                toastTitle="Pledge document uploaded"
                testIdBase="signed-pledge-doc"
              />
              {analyzing && (
                <p className="text-xs text-muted-foreground" data-testid="status-pledge-analyzing">
                  Reading the document for suggested terms...
                </p>
              )}
              {!analyzing && doc && suggestions && !suggestions.payments?.length && (
                <p className="text-xs text-muted-foreground" data-testid="status-pledge-analysis-empty">
                  Couldn't read the schedule from the letter; enter it below.
                </p>
              )}
            </section>

            <section className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="signed-pledge-amount">Pledge amount</Label>
                <Input
                  id="signed-pledge-amount"
                  type="number"
                  min="0.01"
                  step="0.01"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  data-testid="input-signed-pledge-amount"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="signed-pledge-date">Signed date</Label>
                <Input
                  id="signed-pledge-date"
                  type="date"
                  value={signedDate}
                  onChange={(e) => setSignedDate(e.target.value)}
                  data-testid="input-signed-pledge-date"
                />
              </div>
            </section>

            {serverError ? (
              <p
                className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive"
                role="alert"
                data-testid="error-signed-pledge-server"
              >
                {serverError}
              </p>
            ) : null}

            <section className="space-y-2">
              <div className="flex items-baseline justify-between">
                <Label>Allocations</Label>
                <span
                  className={`text-xs tabular-nums ${v.allocTotalOk ? "text-primary" : "text-muted-foreground"}`}
                  data-testid="text-allocation-total"
                >
                  {formatCurrency(v.allocSum)}
                  {Number.isFinite(allocDiff) && cents(allocDiff) !== 0 &&
                    (allocDiff > 0
                      ? ` (${formatCurrency(allocDiff)} unallocated)`
                      : ` (over by ${formatCurrency(-allocDiff)})`)}
                </span>
              </div>
              <div className="divide-y rounded-md border">
                {allocations.map((a, i) => (
                  <div key={a.key} className="space-y-2 p-2" data-testid={`row-signed-allocation-${i}`}>
                    <div className="flex items-center gap-2">
                      <Input
                        type="number"
                        min="0.01"
                        step="0.01"
                        placeholder="Amount"
                        className="h-8 w-32 text-sm tabular-nums"
                        value={a.amount}
                        onChange={(e) => patchAlloc(a.key, { amount: e.target.value })}
                        data-testid={`input-signed-allocation-amount-${i}`}
                      />
                      <Input
                        placeholder="Purpose (e.g. Gen ops FY26)"
                        className="h-8 flex-1 text-sm"
                        value={a.description}
                        onChange={(e) => patchAlloc(a.key, { description: e.target.value })}
                        data-testid={`input-signed-allocation-description-${i}`}
                      />
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7"
                        disabled={allocations.length === 1}
                        onClick={() => setAllocations((xs) => xs.filter((x) => x.key !== a.key))}
                        aria-label="Remove allocation"
                        data-testid={`button-remove-signed-allocation-${i}`}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
               {omittedExistingAllocations && (
                 <p className="text-xs text-amber-700" data-testid="note-signed-allocation-removal">
                   Existing allocations must be removed on the opportunity first.
                 </p>
               )}
                    <Select
                      value={a.entityId ?? ""}
                      onValueChange={(entityId) => patchAlloc(a.key, { entityId })}
                    >
                      <SelectTrigger
                        className="h-8 text-sm"
                        aria-label="Fund"
                        data-testid={`select-signed-allocation-fund-${i}`}
                      >
                        <SelectValue placeholder="Choose a fund" />
                      </SelectTrigger>
                      <SelectContent>
                        {(entitiesQ.data ?? []).map((entity) => (
                          <SelectItem key={entity.id} value={entity.id}>
                            {entity.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <div className="flex items-center gap-2 pl-1">
                      <Checkbox
                        id={`alloc-cond-${a.key}`}
                        checked={a.conditional}
                        onCheckedChange={(c) => patchAlloc(a.key, { conditional: c === true })}
                        data-testid={`checkbox-signed-allocation-conditional-${i}`}
                      />
                      <Label htmlFor={`alloc-cond-${a.key}`} className="text-xs font-normal">
                        Conditional
                      </Label>
                    </div>
                    {a.conditional && (
                      <Textarea
                        rows={2}
                        className={`min-h-[48px] text-sm ${a.conditionText.trim() ? "" : "border-destructive/60"}`}
                        placeholder="Condition language from the pledge document (required)"
                        value={a.conditionText}
                        onChange={(e) => patchAlloc(a.key, { conditionText: e.target.value })}
                        data-testid={`input-signed-allocation-condition-${i}`}
                      />
                    )}
                  </div>
                ))}
              </div>
              <Button
                variant="ghost"
                size="sm"
                onClick={() =>
                  setAllocations((xs) => [
                    ...xs,
                    {
                      key: nextKey(),
                      amount: Number.isFinite(allocDiff) && allocDiff > 0 ? allocDiff.toFixed(2) : "",
                      description: "",
                      conditional: false,
                      conditionText: "",
                    },
                  ])
                }
                data-testid="button-add-signed-allocation"
              >
                <Plus className="mr-1 h-4 w-4" /> Add allocation
              </Button>
            </section>

            <section className="space-y-2">
              <div className="flex items-baseline justify-between">
                <Label>Expected payments</Label>
                <span
                  className={`text-xs tabular-nums ${v.scheduleOk && payments.length ? "text-primary" : "text-muted-foreground"}`}
                  data-testid="text-payment-total"
                >
                  {formatCurrency(v.paySum)}
                  {payments.length > 0 && Number.isFinite(payDiff) && cents(payDiff) !== 0 &&
                    (payDiff > 0
                      ? ` (${formatCurrency(payDiff)} unscheduled)`
                      : ` (over by ${formatCurrency(-payDiff)})`)}
                </span>
              </div>
              {payments.length > 0 ? (
                <div className="divide-y rounded-md border">
                  {payments.map((p, i) => (
                    <div key={p.key} className="flex items-center gap-2 p-2" data-testid={`row-signed-payment-${i}`}>
                      <span className="w-6 text-right text-xs text-muted-foreground tabular-nums">{i + 1}</span>
                      <Input
                        type="date"
                        className="h-8 w-40 text-sm"
                        value={p.expectedDate}
                        onChange={(e) => patchPay(p.key, { expectedDate: e.target.value })}
                        data-testid={`input-signed-payment-date-${i}`}
                      />
                      <Input
                        type="number"
                        min="0.01"
                        step="0.01"
                        placeholder="Amount"
                        className="h-8 flex-1 text-sm tabular-nums"
                        value={p.amount}
                        onChange={(e) => patchPay(p.key, { amount: e.target.value })}
                        data-testid={`input-signed-payment-amount-${i}`}
                      />
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7"
                        onClick={() => setPayments((xs) => xs.filter((x) => x.key !== p.key))}
                        aria-label="Remove payment"
                        data-testid={`button-remove-signed-payment-${i}`}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="rounded-md border border-dashed px-3 py-3 text-sm text-muted-foreground">
                  {fixed
                    ? "No payments yet. Add the first installment, then repeat it to build the schedule."
                    : "No expected payments. Add one only if a reimbursement is known to be imminent."}
                </p>
              )}
               {omittedExistingPayments && (
                 <p className="text-xs text-amber-700" data-testid="note-signed-payment-removal">
                   Existing expected payments must be removed on the opportunity first.
                 </p>
               )}
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    const last = payments[payments.length - 1];
                    setPayments((xs) => [
                      ...xs,
                      {
                        key: nextKey(),
                        expectedDate: last?.expectedDate ? addMonths(last.expectedDate, 12) : signedDate,
                        amount: xs.length === 0 && v.amountOk ? amount : "",
                      },
                    ]);
                  }}
                  data-testid="button-add-signed-payment"
                >
                  <Plus className="mr-1 h-4 w-4" /> Add payment
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={!v.amountOk || payments.length === 0}
                  onClick={splitEvenly}
                  data-testid="button-split-signed-payments"
                >
                  Split amount evenly
                </Button>
              </div>
              {payments.length > 0 && (
                <div className="flex flex-wrap items-end gap-2 rounded-md bg-secondary/60 p-2.5">
                  <div className="space-y-1">
                    <Label className="text-xs">Repeat first payment</Label>
                    <Select value={repeatInterval} onValueChange={setRepeatInterval}>
                      <SelectTrigger className="h-8 w-40 text-sm" data-testid="select-signed-repeat-interval">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="none">No repeat</SelectItem>
                        <SelectItem value="1">Monthly</SelectItem>
                        <SelectItem value="3">Quarterly</SelectItem>
                        <SelectItem value="6">Every 6 months</SelectItem>
                        <SelectItem value="12">Annually</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="signed-repeat-count" className="text-xs">Total payments</Label>
                    <Input
                      id="signed-repeat-count"
                      type="number"
                      min="2"
                      max="100"
                      step="1"
                      className="h-8 w-24 text-sm"
                      value={repeatCount}
                      disabled={repeatInterval === "none"}
                      onChange={(e) => setRepeatCount(e.target.value)}
                      data-testid="input-signed-repeat-count"
                    />
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={repeatInterval === "none" || !repeatValid || !first?.expectedDate}
                    onClick={applyRepeat}
                    data-testid="button-apply-signed-repeat"
                  >
                    <Repeat className="mr-1 h-3.5 w-3.5" /> Build schedule
                  </Button>
                  <p className="w-full text-xs text-muted-foreground">
                    Replaces the list with {repeatValid ? count : "N"} payments copying row 1's date spacing and amount.
                  </p>
                </div>
              )}
            </section>
          </div>

          <aside className="h-fit rounded-md border bg-muted/50 p-3 md:sticky md:top-0">
            <p className="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">Ready to record</p>
            <ul className="space-y-1.5" data-testid="list-signed-pledge-validation">
              <Check_ ok={v.docOk} label="Signed document uploaded" testId="check-doc" />
              <Check_ ok={v.amountOk} label="Pledge amount is positive" testId="check-amount" />
              <Check_ ok={v.dateOk} label="Signed date set" testId="check-date" />
              <Check_ ok={v.allocTotalOk} label="Allocations are positive and equal the pledge amount" testId="check-allocations" />
              <Check_ ok={v.fundOk} label="Every allocation has a fund" testId="check-funds" />
              <Check_ ok={v.condOk} label="Every conditional allocation has condition text" testId="check-conditions" />
              <Check_ ok={v.payPositiveOk} label="Every payment has a date and positive amount" testId="check-payments" />
              {fixed && (
                <Check_ ok={v.scheduleOk} label="Payment schedule equals the pledge amount" testId="check-schedule" />
              )}
            </ul>
          </aside>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>
            Cancel
          </Button>
          <Button disabled={!ready || submitting} onClick={submit} data-testid="button-submit-signed-pledge">
            {submitting ? "Saving…" : "Record signed agreement"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default SignedPledgeDialog;
