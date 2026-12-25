import { db } from "@workspace/db";
import { maskNameSql, type Viewer } from "./identityVisibility";
import { calendarEvents } from "@workspace/db/schema";
import { sql, type SQL } from "drizzle-orm";
import { DEFAULT_INTERNAL_DOMAINS } from "./emailMatcher";
import { calendarEventPhysicalKeySql } from "./calendarEventIdentity";

const FOUNDATION_ORG_ID = "rec6Imee3i0zIjcJ8";

function textArray(values: string[]): SQL {
  return values.length
    ? sql`ARRAY[${sql.join(values.map((value) => sql`${value}`), sql`, `)}]::text[]`
    : sql`ARRAY[]::text[]`;
}

/**
 * A Wildflower school, whose people are effectively internal; any other school
 * is an ordinary outside organization. A school organization is Wildflower's
 * when its email domain is on the admin-managed network list, it has the name
 * of a school in the synced `schools` table, or "Wildflower" is in its name
 * (the charter bodies, which that table does not hold).
 */
function wildflowerSchoolSql(alias: "school_org" | "o"): SQL {
  const org = sql.raw(alias);
  return sql`(${org}.entity_type = 'school' AND (
    ${org}.name ~* '\\mwildflower\\M'
    OR lower(btrim(${org}.email_domain)) = ANY(coalesce(
      (SELECT domains FROM network_school_email_domains WHERE id = 'singleton'), '{}'::text[]
    ))
    OR EXISTS (
      SELECT 1 FROM schools wildflower_school
      WHERE lower(btrim(${org}.name)) IN (
        lower(btrim(wildflower_school.name)),
        lower(btrim(wildflower_school.long_name)),
        lower(btrim(wildflower_school.short_name))
      )
    )
  ))`;
}

/**
 * The manual meeting-note equivalent of the attendee-based meeting rule.
 * Typed/chat notes need a live external CRM link; calendar/Zoom ingestion keeps
 * its existing attendee-driven inclusion/auto-archive path.
 */
export function crmMeetingLinkedRecordEligibleSql(
  links: { personIds: string[]; organizationIds: string[]; householdIds: string[] },
): SQL<boolean> {
  const personIds = textArray(links.personIds);
  const organizationIds = textArray(links.organizationIds);
  const householdIds = textArray(links.householdIds);
  return sql<boolean>`EXISTS (
    SELECT 1
    FROM people p
    WHERE p.id = ANY(${personIds})
      AND p.archived_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM person_suppression_windows w
        WHERE w.person_id = p.id
          AND (w.start_date IS NULL OR w.start_date <= CURRENT_DATE)
          AND (w.end_date IS NULL OR w.end_date >= CURRENT_DATE)
      )
      AND NOT EXISTS (
        SELECT 1 FROM people_entity_roles foundation_role
        WHERE foundation_role.person_id = p.id
          AND foundation_role.organization_id = ${FOUNDATION_ORG_ID}
          AND foundation_role.current = 'current'
      )
      AND NOT EXISTS (
        SELECT 1
        FROM people_entity_roles school_role
        JOIN organizations school_org ON school_org.id = school_role.organization_id
        WHERE school_role.person_id = p.id
          AND school_role.current = 'current'
          AND ${wildflowerSchoolSql("school_org")}
      )
      AND NOT EXISTS (
        SELECT 1 FROM emails school_email
        WHERE school_email.person_id = p.id
          AND lower(split_part(btrim(school_email.email), '@', 2)) = ANY(
            coalesce((SELECT domains FROM network_school_email_domains WHERE id = 'singleton'), '{}'::text[])
          )
      )
    UNION ALL
    SELECT 1
    FROM organizations o
    WHERE o.id = ANY(${organizationIds})
      AND o.archived_at IS NULL
      AND o.id <> ${FOUNDATION_ORG_ID}
      AND (${wildflowerSchoolSql("o")}) IS NOT TRUE
    UNION ALL
    SELECT 1
    FROM households h
    WHERE h.id = ANY(${householdIds})
      AND h.archived_at IS NULL
      AND h.active = true
  )`;
}

/**
 * Invitees plus the organizer, who counts as an attendee even when Google does
 * not list them. `calendar` is the calendar_events table name or alias. A
 * shared calendar's own address (…@group.calendar.google.com) is not a person.
 */
function participantEmailsSql(calendar: string): SQL {
  const organizer = sql.raw(`"${calendar}"."organizer_email"`);
  return sql`(coalesce(${sql.raw(`"${calendar}"."attendee_emails"`)}, '{}'::text[])
    || CASE WHEN ${organizer} LIKE '%calendar.google.com' THEN '{}'::text[]
       ELSE array_remove(ARRAY[${organizer}], NULL) END)`;
}

/**
 * The single authority for CRM meeting inclusion and the external attendee line.
 * Never use titles, organization-domain matches or stored match arrays here.
 * Raw Calendar rows retained for trip availability are a separate concern.
 */
export function meetingAttendeesSql(
  addresses: SQL = participantEmailsSql("calendar_events"),
  owner: SQL = sql`(SELECT email FROM users WHERE id = ${calendarEvents.calendarUserId})`,
  date: SQL = sql`${calendarEvents.startAt}`,
  viewer: Viewer = { id: "", role: "" },
): SQL {
  const domains = sql`coalesce(
    (SELECT domains FROM internal_email_domains WHERE id = 'singleton'),
    ARRAY[${sql.join(DEFAULT_INTERNAL_DOMAINS.map((d) => sql`${d}`), sql`, `)}]::text[]
  )`;
  return sql`(
    SELECT coalesce(jsonb_agg(attendee ORDER BY linked DESC, name, email), '[]'::jsonb)
    FROM (
      SELECT DISTINCT ON (coalesce(p.id, lower(btrim(inv.email))))
        lower(btrim(inv.email)) AS email,
        p.id IS NOT NULL AS linked,
         ${maskNameSql(sql`coalesce(nullif(btrim(concat_ws(' ', p.first_name, p.last_name)), ''), lower(btrim(inv.email)))`, sql.raw("p.anonymous"), sql.raw("p.owner_user_id"), viewer)} AS name,
        jsonb_build_object(
          'email', lower(btrim(inv.email)),
           'name', ${maskNameSql(sql`coalesce(nullif(btrim(concat_ws(' ', p.first_name, p.last_name)), ''), lower(btrim(inv.email)))`, sql.raw("p.anonymous"), sql.raw("p.owner_user_id"), viewer)},
          'personId', p.id,
          'organizations', coalesce((
             SELECT jsonb_agg(jsonb_build_object('id', o.id, 'name', ${maskNameSql(sql.raw("o.name"), sql.raw("o.anonymous"), sql.raw("o.owner_user_id"), viewer)}) ORDER BY ${maskNameSql(sql.raw("o.name"), sql.raw("o.anonymous"), sql.raw("o.owner_user_id"), viewer)})
            FROM organizations o WHERE o.archived_at IS NULL AND o.id IN (
              SELECT r.organization_id FROM people_entity_roles r
              WHERE r.person_id = p.id AND r.current = 'current'
            )
          ), '[]'::jsonb)
        ) AS attendee
      FROM unnest(coalesce(${addresses}, '{}'::text[])) inv(email)
      LEFT JOIN emails em ON lower(btrim(em.email)) = lower(btrim(inv.email))
      LEFT JOIN people p ON p.id = em.person_id AND p.archived_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM person_suppression_windows w WHERE w.person_id=p.id
          AND (w.start_date IS NULL OR w.start_date <= (${date} AT TIME ZONE 'UTC')::date)
          AND (w.end_date IS NULL OR w.end_date >= (${date} AT TIME ZONE 'UTC')::date)
        )
        AND NOT (
          NOT EXISTS (SELECT 1 FROM person_suppression_windows w WHERE w.person_id=p.id)
          AND EXISTS (SELECT 1 FROM emails staff WHERE staff.person_id=p.id
            AND lower(split_part(btrim(staff.email),'@',2)) = ANY(${domains}))
        )
      WHERE lower(btrim(inv.email)) <> lower(btrim(coalesce(${owner}, '')))
        AND position('@' IN inv.email) > 1
        AND NOT (lower(split_part(btrim(inv.email), '@', 2)) = ANY(${domains}))
        AND NOT EXISTS (SELECT 1 FROM users staff_user WHERE lower(btrim(staff_user.email))=lower(btrim(inv.email)))
      ORDER BY coalesce(p.id, lower(btrim(inv.email))), lower(btrim(inv.email))
    ) external_attendees
  )`;
}

export function crmMeetingEligibleSql(attendees?: SQL): SQL<boolean> {
  // Keep school contacts linked in the attendee line. Either a current
  // Wildflower-school affiliation or ANY email on the separate network-school list
  // prevents that
  // person qualifying. This is CRM-only, never staff/mailbox suppression.
  if (attendees) return sql<boolean>`EXISTS (
    SELECT 1 FROM jsonb_array_elements(${attendees}) qualifying_attendee
    WHERE qualifying_attendee->>'personId' IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM people_entity_roles school_role
        JOIN organizations school_org ON school_org.id=school_role.organization_id
        WHERE school_role.person_id=qualifying_attendee->>'personId'
          AND school_role.current='current'
          AND ${wildflowerSchoolSql("school_org")}
      )
      AND NOT EXISTS (
        SELECT 1 FROM emails school_email
        WHERE school_email.person_id=qualifying_attendee->>'personId'
          AND lower(split_part(btrim(school_email.email),'@',2)) = ANY(
            coalesce((SELECT domains FROM network_school_email_domains WHERE id='singleton'), '{}'::text[])
          )
      )
  )`;
  // A physical meeting may have several staff-calendar copies, including an
  // older copy with incomplete invitees. One qualifying copy qualifies it.
  const copyAttendees = meetingAttendeesSql(participantEmailsSql("eligibility_copy"),
    sql`(SELECT email FROM users WHERE id=eligibility_copy.calendar_user_id)`, sql`eligibility_copy.start_at`);
  return sql<boolean>`(${crmMeetingEligibleSql(meetingAttendeesSql())} OR EXISTS (
    SELECT 1 FROM calendar_events eligibility_copy
    -- Literal outer qualifiers are intentional: Drizzle strips column-object
    -- qualifiers in SELECT projections, which would compare the copy to itself.
    WHERE NULLIF(btrim("calendar_events"."gcal_event_id"), '') IS NOT NULL
      AND btrim(eligibility_copy.gcal_event_id)=btrim("calendar_events"."gcal_event_id")
      AND eligibility_copy.id<>"calendar_events"."id"
      AND ${crmMeetingEligibleSql(copyAttendees)}
  ))`;
}

export function meetingManuallyArchivedSql(): SQL<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM calendar_event_archives a
    WHERE a.physical_event_key=${calendarEventPhysicalKeySql()})`;
}

export function meetingStaffRestoredSql(): SQL<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM calendar_event_inclusion_restores r
    WHERE r.physical_event_key=${calendarEventPhysicalKeySql()})`;
}

/** Derived soft archive: no destructive sync cleanup or writes on GET.
 * Preview options represent schema not yet installed by managed Publish.
 */
export function meetingInclusionReviewSql(options: { historicalAdmission?: boolean; withoutRestores?: boolean } = {}): SQL<boolean> {
  return sql<boolean>`(NOT ${crmMeetingEligibleSql()}
    AND ${options.historicalAdmission ? sql`TRUE` : sql`${calendarEvents.crmAdmittedAt} IS NOT NULL`}
    AND NOT ${options.withoutRestores ? sql`FALSE` : meetingStaffRestoredSql()}
    AND NOT ${meetingManuallyArchivedSql()})`;
}

export function crmMeetingVisibleSql(): SQL<boolean> {
  return sql<boolean>`((${crmMeetingEligibleSql()} OR ${meetingStaffRestoredSql()}) AND NOT ${meetingManuallyArchivedSql()})`;
}

export function calendarMeetingActiveSql(): SQL<boolean> {
  return sql<boolean>`(NOT ${meetingManuallyArchivedSql()} AND NOT ${meetingInclusionReviewSql()})`;
}

/** Count physical meetings separately from synced mailbox copies. Read-only. */
export function meetingRuleArchivePreviewSql(options: { historicalAdmission?: boolean; withoutRestores?: boolean } = {}): SQL {
  return sql`SELECT count(*)::int AS calendar_rows,
    count(DISTINCT ${calendarEventPhysicalKeySql()})::int AS physical_meetings
    FROM ${calendarEvents} WHERE ${meetingInclusionReviewSql(options)}`;
}

export async function isCrmMeeting(addresses: string[], owner: string, date: Date): Promise<boolean> {
  const attendees = meetingAttendeesSql(
    sql`ARRAY[${sql.join(addresses.map((a) => sql`${a}`), sql`, `)}]::text[]`,
    sql`${owner}::text`,
    sql`${date.toISOString()}::timestamptz`,
  );
  const result = await db.execute<{ eligible: boolean }>(
    sql`SELECT ${crmMeetingEligibleSql(attendees)} AS eligible`,
  );
  return result.rows[0]?.eligible === true;
}
