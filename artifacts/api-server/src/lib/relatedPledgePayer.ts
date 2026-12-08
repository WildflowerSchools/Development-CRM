import { opportunitiesAndPledges } from "@workspace/db/schema";
import { sql, type SQL } from "drizzle-orm";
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

/**
 * SQL predicate for pledge pickers. It is the inverse of
 * isRelatedPledgePayer: given a legal payment donor, return the pledge donors
 * that may receive that payment. Keeping this beside the write-time check
 * prevents the picker from promising links the mutation endpoint rejects.
 */
export function relatedPledgePayerScope(giftDonor: LinkDonor): SQL {
  if (!hasExactlyOneDonor(giftDonor)) return sql`FALSE`;

  if (giftDonor.organizationId) {
    return sql`(
      ${opportunitiesAndPledges.organizationId} = ${giftDonor.organizationId}
      OR ${opportunitiesAndPledges.individualGiverPersonId} IN (
        SELECT per.person_id
        FROM people_entity_roles per
        WHERE per.organization_id = ${giftDonor.organizationId}
          AND per.connection = 'principal'
          AND per.current = 'current'
      )
      OR ${opportunitiesAndPledges.householdId} IN (
        SELECT p.primary_household_id
        FROM people p
        JOIN people_entity_roles per ON per.person_id = p.id
        WHERE per.organization_id = ${giftDonor.organizationId}
          AND per.connection = 'principal'
          AND per.current = 'current'
          AND p.primary_household_id IS NOT NULL
      )
    )`;
  }

  if (giftDonor.individualGiverPersonId) {
    return sql`(
      ${opportunitiesAndPledges.individualGiverPersonId} = ${giftDonor.individualGiverPersonId}
      OR ${opportunitiesAndPledges.householdId} = (
        SELECT p.primary_household_id
        FROM people p
        WHERE p.id = ${giftDonor.individualGiverPersonId}
      )
      OR ${opportunitiesAndPledges.organizationId} IN (
        SELECT per.organization_id
        FROM people_entity_roles per
        WHERE per.person_id = ${giftDonor.individualGiverPersonId}
          AND per.connection = 'principal'
          AND per.current = 'current'
      )
    )`;
  }

  return sql`(
    ${opportunitiesAndPledges.householdId} = ${giftDonor.householdId}
    OR ${opportunitiesAndPledges.individualGiverPersonId} IN (
      SELECT p.id FROM people p
      WHERE p.primary_household_id = ${giftDonor.householdId}
    )
    OR ${opportunitiesAndPledges.organizationId} IN (
      SELECT per.organization_id
      FROM people p
      JOIN people_entity_roles per ON per.person_id = p.id
      WHERE p.primary_household_id = ${giftDonor.householdId}
        AND per.connection = 'principal'
        AND per.current = 'current'
    )
  )`;
}
