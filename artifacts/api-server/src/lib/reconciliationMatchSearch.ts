import {
  deriveGroup,
  type MatchGroup,
  type MatchMember,
} from "./reconciliationMatchGroups";

/**
 * Read-only investigation for one group's gap: find other records (as whole
 * groups) that would explain it. This is the "investigate first" step that
 * comes before proposing any new record: an exact single match, a gift split
 * across deposits (2 to 3 records summing to the gap), or a larger bulk
 * deposit the money may be buried in.
 */
export type MatchSide = "gift" | "bank" | "quickbooks";

export type MatchCandidate = {
  kind: "exact" | "combination" | "bulk_deposit";
  side: MatchSide;
  groupIds: string[];
  amount: number;
  target: number;
  daysApart: number;
  reason: string;
  resultingStatus: string;
  resultingFlags: string[];
  records: Array<{ groupId: string; sourceType: string; sourceId: string; amount: number; occurredOn: string | null; label: string | null }>;
};

export type SearchOptions = {
  windowDays?: number;
  maxRecords?: number;
  limit?: number;
  query?: string | null;
  /** Override the gap: look for this amount on this side instead. */
  amount?: number | null;
  side?: MatchSide | null;
};

const cents = (value: number) => Math.round((value + Number.EPSILON) * 100);
const DAY = 86_400_000;

function dates(group: Pick<MatchGroup, "members">): number[] {
  return group.members
    .map((member) => member.occurredOn ? Date.parse(member.occurredOn) : NaN)
    .filter((time) => Number.isFinite(time));
}

function daysBetween(a: MatchGroup, b: MatchGroup): number {
  const left = dates(a);
  const right = dates(b);
  if (left.length === 0 || right.length === 0) return 9_999;
  let best = Infinity;
  for (const x of left) for (const y of right) best = Math.min(best, Math.abs(x - y) / DAY);
  return Math.round(best);
}

const has = (group: MatchGroup, type: MatchMember["sourceType"]) =>
  group.members.some((member) => member.sourceType === type);

/** What a candidate group contributes on a side, or null if it can't help there. */
function contribution(group: MatchGroup, side: MatchSide): number | null {
  if (group.notFundraisingReason) return null;
  if (side === "gift") {
    // Gift-side money that has not landed in the bank yet.
    if (!group.totals.hasGift || has(group, "bank_transaction")) return null;
    return group.derived.expectedBankTotal;
  }
  if (side === "bank") {
    // Bank-side money with nothing explaining it yet.
    if (group.totals.hasGift || group.totals.bankTotal <= 0) return null;
    return group.totals.bankTotal - (group.totals.explainedBankPortions ?? 0);
  }
  // QuickBooks records not yet tied to a gift.
  if (group.totals.hasGift || group.totals.quickbooksTotal === 0) return null;
  return group.totals.quickbooksTotal;
}

/** The gaps a group has, as (side, amount still needed) pairs. */
export function groupNeeds(group: MatchGroup): Array<{ side: MatchSide; amount: number }> {
  if (group.notFundraisingReason || group.derived.status === "balanced") return [];
  const needs: Array<{ side: MatchSide; amount: number }> = [];
  const diff = group.derived.bankDifference;
  if (cents(diff) > 0) needs.push({ side: "gift", amount: diff });
  if (cents(diff) < 0 && group.totals.hasGift) needs.push({ side: "bank", amount: -diff });
  if (group.totals.hasGift) {
    const toGross = group.totals.giftTotal - group.totals.quickbooksTotal;
    const toNet = group.derived.expectedBankTotal - group.totals.quickbooksTotal;
    if (cents(toGross) !== 0 && cents(toNet) !== 0) {
      if (cents(toGross) > 0) needs.push({ side: "quickbooks", amount: toGross });
      if (cents(toNet) > 0 && cents(toNet) !== cents(toGross)) needs.push({ side: "quickbooks", amount: toNet });
    }
  } else if (group.totals.bankTotal > 0 && group.totals.quickbooksTotal === 0) {
    needs.push({ side: "quickbooks", amount: group.totals.bankTotal });
  }
  return needs;
}

export function simulateMerge(groups: MatchGroup[]) {
  const members = groups.flatMap((group) => group.members);
  const adjustments = groups.reduce(
    (total, group) => ({
      fees: total.fees + group.adjustments.fees,
      explainedBankPortions: total.explainedBankPortions + group.adjustments.explainedBankPortions,
    }),
    { fees: 0, explainedBankPortions: 0 },
  );
  return deriveGroup(members, adjustments, groups.find((g) => g.notFundraisingReason)?.notFundraisingReason ?? null, false);
}

function textMatches(group: MatchGroup, query: string) {
  const q = query.toLowerCase();
  return group.members.some((member) => `${member.label ?? ""} ${member.sourceId}`.toLowerCase().includes(q));
}

export function searchForMatch(target: MatchGroup, all: MatchGroup[], options: SearchOptions = {}): {
  needs: Array<{ side: MatchSide; amount: number }>;
  candidates: MatchCandidate[];
} {
  const windowDays = options.windowDays ?? 45;
  const maxRecords = Math.min(Math.max(options.maxRecords ?? 3, 1), 3);
  const limit = options.limit ?? 15;
  const needs = options.amount != null && options.side
    ? [{ side: options.side, amount: options.amount }]
    : groupNeeds(target);
  const candidates: MatchCandidate[] = [];

  for (const need of needs) {
    const want = cents(need.amount);
    if (want <= 0) continue;
    const pool = all
      .filter((group) => group.id !== target.id)
      .map((group) => ({ group, value: contribution(group, need.side), days: daysBetween(target, group) }))
      .filter((entry): entry is { group: MatchGroup; value: number; days: number } =>
        entry.value != null && cents(entry.value) > 0 && entry.days <= windowDays)
      .filter((entry) => !options.query || textMatches(entry.group, options.query));

    const make = (kind: MatchCandidate["kind"], picked: typeof pool, reason: string): MatchCandidate => {
      const simulated = simulateMerge([target, ...picked.map((p) => p.group)]);
      return {
        kind,
        side: need.side,
        groupIds: picked.map((p) => p.group.id),
        amount: picked.reduce((total, p) => total + p.value, 0),
        target: need.amount,
        daysApart: Math.max(...picked.map((p) => p.days)),
        reason,
        resultingStatus: simulated.derived.status,
        resultingFlags: simulated.derived.flags,
        records: picked.flatMap((p) => p.group.members.map((member) => ({
          groupId: p.group.id,
          sourceType: member.sourceType,
          sourceId: member.sourceId,
          amount: member.amount,
          occurredOn: member.occurredOn,
          label: member.label,
        }))),
      };
    };

    const exact = pool.filter((entry) => cents(entry.value) === want).sort((a, b) => a.days - b.days);
    for (const entry of exact) {
      candidates.push(make("exact", [entry], `Same amount on the ${need.side} side, ${entry.days} day(s) apart.`));
    }

    if (maxRecords >= 2) {
      // Splits: only smaller pieces can add up to the gap.
      const pieces = pool.filter((entry) => cents(entry.value) < want).sort((a, b) => a.days - b.days).slice(0, 40);
      const byValue = new Map<number, number[]>();
      pieces.forEach((entry, index) => {
        const key = cents(entry.value);
        byValue.set(key, [...(byValue.get(key) ?? []), index]);
      });
      for (let i = 0; i < pieces.length; i++) {
        const rest = want - cents(pieces[i].value);
        for (const j of byValue.get(rest) ?? []) {
          if (j > i) candidates.push(make("combination", [pieces[i], pieces[j]], `Two ${need.side}-side records add up to the gap.`));
        }
        if (maxRecords >= 3) {
          for (let j = i + 1; j < pieces.length; j++) {
            const remaining = rest - cents(pieces[j].value);
            if (remaining <= 0) continue;
            for (const k of byValue.get(remaining) ?? []) {
              if (k > j) candidates.push(make("combination", [pieces[i], pieces[j], pieces[k]], `Three ${need.side}-side records add up to the gap.`));
            }
          }
        }
      }
    }

    if (need.side === "bank") {
      // Money buried in a larger deposit: a bigger unexplained bank amount.
      const bulk = all
        .filter((group) => group.id !== target.id && !group.notFundraisingReason && group.totals.bankTotal > 0)
        .map((group) => ({ group, unexplained: group.derived.bankDifference, days: daysBetween(target, group) }))
        .filter((entry) => cents(entry.unexplained) > want && entry.days <= windowDays)
        .filter((entry) => !options.query || textMatches(entry.group, options.query))
        .sort((a, b) => a.days - b.days)
        .slice(0, 5);
      for (const entry of bulk) {
        candidates.push(make("bulk_deposit", [{ group: entry.group, value: entry.unexplained, days: entry.days }],
          `A larger deposit with ${entry.unexplained.toFixed(2)} unexplained may contain this money.`));
      }
    }
  }

  const rank = { exact: 0, combination: 1, bulk_deposit: 2 } as const;
  candidates.sort((a, b) =>
    (a.resultingStatus === "balanced" ? 0 : 1) - (b.resultingStatus === "balanced" ? 0 : 1)
    || rank[a.kind] - rank[b.kind]
    || a.groupIds.length - b.groupIds.length
    || a.daysApart - b.daysApart);
  return { needs, candidates: candidates.slice(0, limit) };
}
