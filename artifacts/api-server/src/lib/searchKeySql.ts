import { sql, type SQL, type SQLWrapper } from "drizzle-orm";

// Punctuation- and spacing-tolerant name search.
//
// A "search key" is the name lowercased, with "&" and the whole word "and"
// removed, then with everything that is not a letter or digit removed. So
// "M&T Bank", "M & T Bank", "M+T Bank", "M and T Bank" and "m.t. bank" all
// have the key "mtbank", and a typed "M+T" (key "mt") finds every one of them.
//
// Treating "&" and "and" as the same (Matt, Dec 21 2026) is done by dropping
// both, so "Barnes and Noble" and "Barnes & Noble" share "barnesnoble". Only
// the whole word "and" is dropped: "Andrew" and "Sandoval" keep their letters.
//
// The key is computed inside the query for the column and for the typed text
// alike, so both sides go through the same Postgres rules; nothing is stored
// and no index or migration is needed. `searchKey()` mirrors the SQL in
// TypeScript, for tests and for deciding whether a typed query has enough of a
// key to search by (see MIN_KEY_LEN).

/** Keys shorter than this are too broad to match on ("m" is in most names). */
export const MIN_KEY_LEN = 2;

/** TypeScript mirror of `searchKeySql`. */
export function searchKey(value: string | null | undefined): string {
  return (value ?? "")
    .toLowerCase()
    .replace(/&|\band\b/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

/** SQL search key of a column, expression or (parameterised) typed string. */
export function searchKeySql(value: SQLWrapper | string): SQL<string> {
  return sql<string>`regexp_replace(regexp_replace(lower(coalesce((${value})::text, '')), '&|\\mand\\M', '', 'g'), '[^[:alnum:]]+', '', 'g')`;
}

/** True when the typed query has a key long enough to search by. */
export function hasSearchKey(q: string): boolean {
  return searchKey(q).length >= MIN_KEY_LEN;
}

/**
 * The key comparison for one column, or undefined when the typed query's key
 * is too short. `mode` picks exact, prefix or substring.
 */
export function searchKeyMatchSql(
  col: SQLWrapper,
  q: string,
  mode: "exact" | "prefix" | "contains" = "contains",
): SQL | undefined {
  if (!hasSearchKey(q)) return undefined;
  const colKey = searchKeySql(col);
  const qKey = searchKeySql(q);
  if (mode === "exact") return sql`${colKey} = ${qKey}`;
  if (mode === "prefix") return sql`starts_with(${colKey}, ${qKey})`;
  return sql`strpos(${colKey}, ${qKey}) > 0`;
}

/**
 * The standard name filter for list pages and pickers: the old substring
 * `ILIKE '%q%'`, or the punctuation-tolerant key match.
 */
export function nameSearchSql(cols: SQLWrapper | SQLWrapper[], q: string): SQL {
  const list = Array.isArray(cols) ? cols : [cols];
  const like = `%${q}%`;
  const parts: SQL[] = [];
  for (const col of list) {
    parts.push(sql`${col} ILIKE ${like}`);
    const key = searchKeyMatchSql(col, q);
    if (key) parts.push(key);
  }
  return sql`(${sql.join(parts, sql` OR `)})`;
}
