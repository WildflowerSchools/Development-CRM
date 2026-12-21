import { describe, expect, it } from "vitest";
import { hasSearchKey, searchKey } from "./searchKeySql";

describe("searchKey", () => {
  it("gives the same key to punctuation, spacing and & / and variants", () => {
    const variants = ["M&T Bank", "M & T Bank", "M+T Bank", "M and T Bank", "m.t. bank", "MT-Bank"];
    for (const v of variants) expect(searchKey(v), v).toBe("mtbank");
  });

  it("drops only the whole word 'and'", () => {
    expect(searchKey("Andrew Sandoval")).toBe("andrewsandoval");
    expect(searchKey("Barnes and Noble")).toBe(searchKey("Barnes & Noble"));
    expect(searchKey("AND")).toBe("");
  });

  it("keeps letters outside ASCII and digits", () => {
    expect(searchKey("Fundación Niño 21")).toBe("fundaciónniño21");
  });

  it("needs at least two key characters to search by", () => {
    expect(hasSearchKey("M+")).toBe(false);
    expect(hasSearchKey(" & ")).toBe(false);
    expect(hasSearchKey("M+T")).toBe(true);
  });
});
