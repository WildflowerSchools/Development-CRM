/**
 * Fill one page of a newest-first (or oldest-first) list without reading the
 * rest of it, for lists that store one copy per mailbox or calendar and whose
 * inclusion rule is too expensive to check against every row.
 *
 * Returns exactly the rows a full DISTINCT ON over the filtered set would: a
 * candidate is kept only when it is the canonical copy for its key among all
 * copies that pass the same filters. `total` is exact when the list ends on
 * this page; otherwise it is a minimum, one more than the rows read so far.
 */
export async function readPageInOrder(options: {
  offset: number;
  limit: number;
  /** Filtered rows in list order. */
  candidates: (skip: number, take: number) => Promise<{ id: string; key: string }[]>;
  /** The preferred filtered copy for each key. */
  canonicalIds: (keys: string[]) => Promise<string[]>;
}): Promise<{ ids: string[]; total: number; totalIsMinimum: boolean }> {
  const { offset, limit } = options;
  const needed = offset + limit + 1;
  const take = needed + 25;
  const kept = new Set<string>();
  for (let skip = 0; kept.size < needed; skip += take) {
    const batch = await options.candidates(skip, take);
    if (batch.length) {
      const canonical = new Set(
        await options.canonicalIds([...new Set(batch.map((row) => row.key))]),
      );
      for (const row of batch) if (canonical.has(row.id)) kept.add(row.id);
    }
    if (batch.length < take) break;
  }
  const totalIsMinimum = kept.size >= needed;
  return {
    ids: [...kept].slice(offset, offset + limit),
    total: totalIsMinimum ? needed : kept.size,
    totalIsMinimum,
  };
}
