import { describe, expect, it } from "vitest";
import { ActivityMutationError, guardConnectorEdit } from "../lib/activityMutations";

describe("chief connector edit guard", () => {
  it("permits the same clear and link-removal semantics as the CRM UI", () => {
    expect(() => guardConnectorEdit({
      notes: "",
      ownerUserId: null,
      personIds: ["person-1"],
    }, {
      notes: "Prior notes",
      ownerUserId: "owner-1",
      personIds: ["person-1", "person-2"],
    })).not.toThrow();
  });

  it("still rejects empty edits and oversize values", () => {
    expect(() => guardConnectorEdit({})).toThrow(ActivityMutationError);
    expect(() => guardConnectorEdit({ notes: "x".repeat(40_001) })).toThrow(ActivityMutationError);
    expect(() => guardConnectorEdit({ personIds: Array.from({ length: 101 }, (_, index) => `person-${index}`) })).toThrow(ActivityMutationError);
    expect(() => guardConnectorEdit({ personIds: ["x".repeat(301)] })).toThrow(ActivityMutationError);
  });
});
