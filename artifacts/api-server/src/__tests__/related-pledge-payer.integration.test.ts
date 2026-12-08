import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, inArray, like } from "drizzle-orm";
import { db, households, organizations, people, peopleEntityRoles } from "@workspace/db";
import { isRelatedPledgePayer } from "../lib/relatedPledgePayer";

const HAS_DB = Boolean(process.env.DATABASE_URL);
const RUN = `related_pledge_payer_${Date.now()}`;
const ids = {
  household: `${RUN}_household`,
  member: `${RUN}_member`,
  outsider: `${RUN}_outsider`,
  principalOrg: `${RUN}_principal_org`,
  unrelatedOrg: `${RUN}_unrelated_org`,
};

const person = (id: string) => ({
  organizationId: null,
  individualGiverPersonId: id,
  householdId: null,
});
const household = (id: string) => ({
  organizationId: null,
  individualGiverPersonId: null,
  householdId: id,
});
const organization = (id: string) => ({
  organizationId: id,
  individualGiverPersonId: null,
  householdId: null,
});

async function seedRole(
  personId: string,
  organizationId: string,
  current: "current" | "past" = "current",
) {
  await db.insert(peopleEntityRoles).values({
    id: `${RUN}_role_${personId}_${organizationId}_${current}`,
    personId,
    entityType: "organization",
    organizationId,
    connection: "principal",
    current,
  });
}

beforeAll(async () => {
  if (!HAS_DB) return;
  await db.insert(households).values({
    id: ids.household,
    name: `${RUN} household`,
  });
  await db.insert(organizations).values([
    { id: ids.principalOrg, name: `${RUN} principal org` },
    { id: ids.unrelatedOrg, name: `${RUN} unrelated org` },
  ]);
  await db.insert(people).values([
    {
      id: ids.member,
      fullName: `${RUN} member`,
      primaryHouseholdId: ids.household,
    },
    {
      id: ids.outsider,
      fullName: `${RUN} outsider`,
    },
  ]);
  await seedRole(ids.member, ids.principalOrg);
  await seedRole(ids.outsider, ids.unrelatedOrg, "past");
});

afterAll(async () => {
  if (!HAS_DB) return;
  await db
    .delete(peopleEntityRoles)
    .where(like(peopleEntityRoles.id, `${RUN}_role_%`));
  await db.delete(people).where(inArray(people.id, [ids.member, ids.outsider]));
  await db
    .delete(organizations)
    .where(inArray(organizations.id, [ids.principalOrg, ids.unrelatedOrg]));
  await db.delete(households).where(eq(households.id, ids.household));
});

describe.skipIf(!HAS_DB)("isRelatedPledgePayer", () => {
  it("allows a household member to pay their household pledge", async () => {
    await expect(
      isRelatedPledgePayer(db, person(ids.member), household(ids.household)),
    ).resolves.toBe(true);
  });

  it("allows a household member's current-principal organization to pay their household pledge", async () => {
    await expect(
      isRelatedPledgePayer(
        db,
        organization(ids.principalOrg),
        household(ids.household),
      ),
    ).resolves.toBe(true);
  });

  it("allows a person's primary household to pay their pledge", async () => {
    await expect(
      isRelatedPledgePayer(db, household(ids.household), person(ids.member)),
    ).resolves.toBe(true);
  });

  it("allows a person's current-principal organization to pay their pledge", async () => {
    await expect(
      isRelatedPledgePayer(db, organization(ids.principalOrg), person(ids.member)),
    ).resolves.toBe(true);
  });

  it("allows an organization's current principal and that person's household to pay its pledge", async () => {
    await expect(
      isRelatedPledgePayer(db, person(ids.member), organization(ids.principalOrg)),
    ).resolves.toBe(true);
    await expect(
      isRelatedPledgePayer(
        db,
        household(ids.household),
        organization(ids.principalOrg),
      ),
    ).resolves.toBe(true);
  });

  it("rejects unrelated donors and former principals", async () => {
    await expect(
      isRelatedPledgePayer(
        db,
        person(ids.outsider),
        organization(ids.principalOrg),
      ),
    ).resolves.toBe(false);
    await expect(
      isRelatedPledgePayer(
        db,
        organization(ids.unrelatedOrg),
        person(ids.outsider),
      ),
    ).resolves.toBe(false);
  });
});
