import { describe, expect, it, vi } from "vitest";
import { readPageInOrder } from "../lib/newestPage";

type Row = { id: string; key: string; rank: number };

function source(rows: Row[]) {
  const candidates = vi.fn(async (skip: number, take: number) =>
    rows.slice(skip, skip + take));
  const canonicalIds = async (keys: string[]) =>
    keys.map((key) =>
      rows.filter((row) => row.key === key).sort((a, b) => a.rank - b.rank)[0]!.id);
  return { candidates, canonicalIds };
}

const distinct = (count: number): Row[] =>
  Array.from({ length: count }, (_, i) => ({ id: `r${i}`, key: `k${i}`, rank: 0 }));

describe("readPageInOrder", () => {
  it("stops after the page on a long list", async () => {
    const rows = source(distinct(1000));
    const page = await readPageInOrder({ offset: 0, limit: 50, ...rows });
    expect(page.ids).toEqual(distinct(50).map((row) => row.id));
    expect(page).toMatchObject({ total: 51, totalIsMinimum: true });
    expect(rows.candidates).toHaveBeenCalledTimes(1);
  });

  it("keeps the preferred copy even when it sits in a later batch", async () => {
    const rows = distinct(200);
    rows[0] = { id: "worse", key: "shared", rank: 2 };
    rows[150] = { id: "better", key: "shared", rank: 1 };
    const page = await readPageInOrder({ offset: 0, limit: 200, ...source(rows) });
    expect(page.ids).toEqual(rows.filter((row) => row.id !== "worse").map((row) => row.id));
    expect(page).toMatchObject({ total: 199, totalIsMinimum: false });
  });

  it("keeps reading when a batch is mostly duplicate copies", async () => {
    const rows = [
      ...Array.from({ length: 100 }, (_, i) => ({ id: `d${i}`, key: "same", rank: i })),
      ...distinct(30),
    ];
    const page = await readPageInOrder({ offset: 0, limit: 10, ...source(rows) });
    expect(page.ids).toEqual(["d0", ...distinct(9).map((row) => row.id)]);
  });

  it("returns an empty page past the end with the exact total", async () => {
    const page = await readPageInOrder({ offset: 20, limit: 10, ...source(distinct(12)) });
    expect(page).toEqual({ ids: [], total: 12, totalIsMinimum: false });
  });
});
