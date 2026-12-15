import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Guard visible copy without importing every page's network/auth dependencies.
// Identifiers, URLs and stored values deliberately retain their original names.
const source = (path: string) =>
  readFileSync(resolve(process.cwd(), "src", path), "utf8");

describe("fundraising terminology", () => {
  it.each([
    "components/giving-pipeline-card.tsx",
    "components/dashboard-priorities-card.tsx",
    "components/layout.tsx",
    "pages/dashboard.tsx",
    "pages/fiscal-year-report.tsx",
    "pages/fiscal-year-detail.tsx",
    "pages/funding-entities.tsx",
    "pages/individuals.tsx",
    "pages/moves.tsx",
    "pages/development-meetings.tsx",
    "pages/projections.tsx",
  ])("%s uses opportunities instead of open asks in visible copy", (path) => {
    const copy = source(path)
      .split("\n")
      .filter((line) => !/^\s*(\/\/|\*)/.test(line))
      .join("\n");
    expect(copy).not.toMatch(/\bopen asks?\b/i);
    expect(copy).not.toMatch(/\bunpaid commitments?\b/i);
    expect(copy).toMatch(/open opportunit(y|ies)/i);
  });

  it.each([
    "pages/gifts.tsx",
    "pages/opportunity-detail.tsx",
    "components/payment-evidence-picker-dialog.tsx",
    "components/record-received-gift-dialog.tsx",
    "components/donor-record-actions.tsx",
  ])("%s says Record a gift", (path) => {
    expect(source(path)).toContain("Record a gift");
    expect(source(path)).not.toContain("Record received gift");
  });

  it("retains lifecycle wording and technical keys", () => {
    expect(source("pages/opportunity-detail.tsx")).toContain(
      "Edit verbal or email commitment to make a formal written pledge…",
    );
    expect(source("pages/opportunity-detail.tsx")).toContain(
      "Record a verbal or email commitment to make a formal written pledge…",
    );
    expect(source("pages/opportunity-detail.tsx")).toContain(
      "Edit verbal gift commitment…",
    );
    expect(source("pages/moves.tsx")).toContain('colKey="openAsks"');
    expect(source("pages/fiscal-year-detail.tsx")).toContain('"open-asks":');
    expect(source("components/record-received-gift-dialog.tsx")).toContain(
      "<DialogTitle>Record a gift</DialogTitle>",
    );
  });
});
