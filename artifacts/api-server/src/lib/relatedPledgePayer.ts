import { sql } from "drizzle-orm";
import {
  donorsMatch,
  hasExactlyOneDonor,
  type LinkDonor,
} from "./quickbooksLink";

/**
 * Shared authority for whether a gift's legal donor may pay a pledge owned by a
 * related donor. This deliberately mirrors the current-primary-household /
 * current-principal relationship set used by related-giving credit.
 *
 * It is intentionally narrower than donor routing: routing changes giving
 * credit, while this rule authorizes a payment relationship without changing
 * either record's donor of record.
 */
export async function isRelatedPledgePayer(
  exec: { execute: (query: ReturnType<typeof sql>) => Promise<{ rows: unknown[] }> },
  giftDonor: LinkDonor,
  pledgeDonor: LinkDonor,
): Promise<boolean> {
  if (!hasExactlyOneDonor(giftDonor) || !hasExactlyOneDonor(pledgeDonor)) {
    return false;
  }
  if (donorsMatch(giftDonor, pledgeDonor)) return true;

  const [row] = (
    await exec.execute(sql`
      SELECT EXISTS (
        SELECT 1
        WHERE (
          ${pledgeDonor.householdId}::text IS NOT NULL
          AND (
            EXISTS (
              SELECT 1 FROM people p
              WHERE p.id = ${giftDonor.individualGiverPersonId}::text
                AND p.primary_household_id = ${pledgeDonor.householdId}::text
            )
            OR EXISTS (
              SELECT 1
              FROM people p
              JOIN people_entity_roles per ON per.person_id = p.id
              WHERE p.primary_household_id = ${pledgeDonor.householdId}::text
                AND per.organization_id = ${giftDonor.organizationId}::text
                AND per.connection = 'principal'
                AND per.current = 'current'
            )
          )
        )
        OR (
          ${pledgeDonor.individualGiverPersonId}::text IS NOT NULL
          AND (
            EXISTS (
              SELECT 1 FROM people p
              WHERE p.id = ${pledgeDonor.individualGiverPersonId}::text
                AND p.primary_household_id = ${giftDonor.householdId}::text
            )
            OR EXISTS (
              SELECT 1 FROM people_entity_roles per
              WHERE per.person_id = ${pledgeDonor.individualGiverPersonId}::text
                AND per.organization_id = ${giftDonor.organizationId}::text
                AND per.connection = 'principal'
                AND per.current = 'current'
            )
          )
        )
        OR (
          ${pledgeDonor.organizationId}::text IS NOT NULL
          AND (
            EXISTS (
              SELECT 1 FROM people_entity_roles per
              WHERE per.person_id = ${giftDonor.individualGiverPersonId}::text
                AND per.organization_id = ${pledgeDonor.organizationId}::text
                AND per.connection = 'principal'
                AND per.current = 'current'
            )
            OR EXISTS (
              SELECT 1
              FROM people p
              JOIN people_entity_roles per ON per.person_id = p.id
              WHERE p.primary_household_id = ${giftDonor.householdId}::text
                AND per.organization_id = ${pledgeDonor.organizationId}::text
                AND per.connection = 'principal'
                AND per.current = 'current'
            )
          )
        )
      ) AS related
    `)
  ).rows as Array<{ related: boolean }>;

  return row?.related === true;
}
