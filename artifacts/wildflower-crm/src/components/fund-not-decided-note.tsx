import { formatCurrency } from "@/lib/format";

/**
 * Open pipeline money whose fund nobody has chosen yet. With a fund filter on
 * it is not in the totals shown, so it is named here instead of going missing.
 */
export function FundNotDecidedNote({
  ask,
  weighted,
  filtered,
  testId,
}: {
  ask: string | null | undefined;
  weighted: string | null | undefined;
  filtered: boolean;
  testId: string;
}) {
  if (!(Number(ask) > 0)) return null;
  const amounts = `${formatCurrency(ask)} in open opportunities (${formatCurrency(weighted)} weighted)`;
  return (
    <p className="text-xs text-muted-foreground" data-testid={testId}>
      <span className="font-medium text-foreground">Fund not decided:</span>{" "}
      {filtered
        ? `${amounts}. Not included in these totals because a fund is selected.`
        : `${amounts}, included in these totals.`}
    </p>
  );
}
