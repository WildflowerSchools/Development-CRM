import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import {
  emailAttachments,
  emailMessages,
  emails,
  households,
  organizations,
  people,
  personSuppressionWindows,
} from "@workspace/db/schema";
import {
  and,
  asc,
  count,
  desc,
  eq,
  ilike,
  inArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import {
  ListEmailMessagesQueryParams,
  UpdateEmailMessagePrivacyBody,
} from "@workspace/api-zod";
import { requireAuth } from "../middlewares/requireAuth";
import { getAppUser } from "../lib/appRequest";
import {
  asyncHandler,
  notFound,
  paramId,
  parseBoolQuery,
  parseOrBadRequest,
  parsePagination,
} from "../lib/helpers";
import { computeTracking } from "../lib/emailTrackingEnrich";
import { organizationActivityArrayScope } from "../lib/organizationActivityScope";
import {
  isInternalEmailAddress,
  loadInternalDomains,
} from "../lib/emailMatcher";
import { readPageInOrder } from "../lib/newestPage";
import { listableEmailSql } from "../lib/emailDeliveryState";

/**
 * Read-only-ish surface over the synced Gmail messages. The sync
 * worker is the only writer for body / participants; the only thing
 * a CRM user can mutate from the UI is the privacy flag, and only
 * if they're the mailbox owner.
 *
 * Privacy semantics (applied at the SQL layer, never client-side):
 *
 *   visible to caller = (is_private = false) OR (mailbox_user_id = caller.id)
 *
 * The same predicate is appended to both the list endpoint and the
 * single-record GET so private messages stay invisible to everyone
 * but the mailbox owner.
 */
const router: IRouter = Router();
router.use(requireAuth);

function visibleToCaller(callerId: string): SQL {
  return or(
    eq(emailMessages.isPrivate, false),
    eq(emailMessages.mailboxUserId, callerId),
  )!;
}

/**
 * Global Feed scope: an email is CRM activity only when one of its stored
 * match-array IDs is still an active CRM record. Person matches reapply the
 * same date-sensitive suppression and staff-default exclusion rules as Gmail
 * matching so stale arrays cannot put staff or suppressed people in the Feed.
 *
 * Record pages deliberately do not use this predicate: their historical,
 * explicitly scoped activity behavior remains unchanged.
 */
function crmMatchedEmailSql(
  internalDomains: ReadonlySet<string>,
): SQL<boolean> {
  const domains = [...internalDomains];
  const internalDomainArray =
    domains.length > 0
      ? sql`ARRAY[${sql.join(domains.map((domain) => sql`${domain}`), sql`, `)}]::text[]`
      : sql`ARRAY[]::text[]`;

  return sql<boolean>`(
    EXISTS (
      SELECT 1
      FROM people matched_person
      WHERE matched_person.archived_at IS NULL
        AND matched_person.id = ANY(coalesce(${emailMessages.matchedPersonIds}, '{}'::text[]))
        AND NOT EXISTS (
          SELECT 1
          FROM person_suppression_windows suppression_window
          WHERE suppression_window.person_id = matched_person.id
            AND (suppression_window.start_date IS NULL OR suppression_window.start_date <= (${emailMessages.sentAt} AT TIME ZONE 'UTC')::date)
            AND (suppression_window.end_date IS NULL OR suppression_window.end_date >= (${emailMessages.sentAt} AT TIME ZONE 'UTC')::date)
        )
        AND NOT (
          NOT EXISTS (
            SELECT 1
            FROM person_suppression_windows any_window
            WHERE any_window.person_id = matched_person.id
          )
          AND EXISTS (
            SELECT 1
            FROM emails staff_email
            WHERE staff_email.person_id = matched_person.id
              AND lower(split_part(btrim(staff_email.email), '@', 2)) = ANY(${internalDomainArray})
          )
        )
    )
    OR EXISTS (
      SELECT 1
      FROM organizations matched_organization
      WHERE matched_organization.archived_at IS NULL
        AND matched_organization.id = ANY(coalesce(${emailMessages.matchedOrganizationIds}, '{}'::text[]))
    )
    OR EXISTS (
      SELECT 1
      FROM households matched_household
      WHERE matched_household.archived_at IS NULL
        AND matched_household.id = ANY(coalesce(${emailMessages.matchedHouseholdIds}, '{}'::text[]))
    )
  )`;
}

async function knownSenderAddresses(
  addresses: readonly (string | null | undefined)[],
): Promise<Set<string>> {
  const normalized = [
    ...new Set(
      addresses
        .map((value) => value?.trim().toLowerCase())
        .filter((value): value is string => !!value),
    ),
  ];
  if (normalized.length === 0) return new Set();
  const rows = await db
    .select({ email: emails.email })
    .from(emails)
    .where(inArray(sql<string>`lower(trim(${emails.email}))`, normalized));
  return new Set(rows.map((row) => row.email.trim().toLowerCase()));
}

router.get(
  "/email-messages",
  asyncHandler(async (req, res) => {
    const user = getAppUser(req);
    if (!user) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    const q = parseOrBadRequest(ListEmailMessagesQueryParams, req.query, res);
    if (!q) return;
    const { limit, page, offset } = parsePagination(q);
    // Superseded or discarded Gmail drafts are kept but never listed.
    const filters: SQL[] = [visibleToCaller(user.id), listableEmailSql()];
    const internalDomains = q.crmMatchedOnly
      ? await loadInternalDomains()
      : null;
    if (internalDomains) {
      filters.push(crmMatchedEmailSql(internalDomains));
    }
    if (q.search) {
      const term = `%${q.search}%`;
      const orClause = or(
        ilike(emailMessages.subject, term),
        ilike(emailMessages.snippet, term),
        ilike(emailMessages.bodyText, term),
      );
      if (orClause) filters.push(orClause);
    }
    if (q.mailboxUserId) {
      filters.push(eq(emailMessages.mailboxUserId, q.mailboxUserId));
    }
    if (q.personId) {
      filters.push(
        sql`${emailMessages.matchedPersonIds} @> ARRAY[${q.personId}]::text[]`,
      );
    }
    if (q.organizationId) {
      filters.push(
        parseBoolQuery(req, "includeLinkedPeople") === true
          ? organizationActivityArrayScope(
              q.organizationId,
              sql`${emailMessages.matchedOrganizationIds}`,
              sql`${emailMessages.matchedPersonIds}`,
            )
          : sql`${emailMessages.matchedOrganizationIds} @> ARRAY[${q.organizationId}]::text[]`,
      );
    }
    if (q.householdId) {
      filters.push(
        sql`${emailMessages.matchedHouseholdIds} @> ARRAY[${q.householdId}]::text[]`,
      );
    }
    const where = and(...filters);

    // Deduplicate across mailboxes: the same physical Gmail message is stored
    // once per synced mailbox (unique key = mailboxUserId + gmailMessageId), so
    // a donor who corresponds with two staff users whose Gmail is synced would
    // otherwise see the same email twice. DISTINCT ON (gmail_message_id) keeps
    // one row per thread message, preferring the SENT copy over an INBOX copy
    // for a richer "from" perspective, then falling back to sentAt DESC.
    const selectedFields = {
      id: emailMessages.id,
      gmailMessageId: emailMessages.gmailMessageId,
      gmailThreadId: emailMessages.gmailThreadId,
      mailboxUserId: emailMessages.mailboxUserId,
      direction: emailMessages.direction,
      sentAt: emailMessages.sentAt,
      subject: emailMessages.subject,
      snippet: emailMessages.snippet,
      fromEmail: emailMessages.fromEmail,
      toEmails: emailMessages.toEmails,
      ccEmails: emailMessages.ccEmails,
      bccEmails: emailMessages.bccEmails,
      hasAttachments: emailMessages.hasAttachments,
      isPrivate: emailMessages.isPrivate,
      matchedPersonIds: emailMessages.matchedPersonIds,
      matchedOrganizationIds: emailMessages.matchedOrganizationIds,
      matchedHouseholdIds: emailMessages.matchedHouseholdIds,
      aiSummary: emailMessages.aiSummary,
      isDraft: emailMessages.isDraft,
    };
    // Prefer sent over inbox so the outgoing perspective is canonical.
    const canonicalOrder = [
      emailMessages.gmailMessageId,
      sql`(CASE WHEN ${emailMessages.direction} = 'sent' THEN 0 ELSE 1 END)`,
      desc(emailMessages.sentAt),
      emailMessages.id,
    ] as const;
    let ids: string[];
    let total: number;
    let totalIsMinimum: boolean | undefined;
    if (parseBoolQuery(req, "skipTotal") === true) {
      // The Feed: check the CRM-match rule only for the rows being shown.
      ({ ids, total, totalIsMinimum } = await readPageInOrder({
        offset,
        limit,
        candidates: (skip, take) => db
          .select({ id: emailMessages.id, key: emailMessages.gmailMessageId })
          .from(emailMessages)
          .where(where)
          .orderBy(desc(emailMessages.sentAt), emailMessages.id)
          .limit(take)
          .offset(skip),
        canonicalIds: async (keys) => (await db
          .selectDistinctOn([emailMessages.gmailMessageId], { id: emailMessages.id })
          .from(emailMessages)
          .where(and(inArray(emailMessages.gmailMessageId, keys), where))
          .orderBy(...canonicalOrder)).map((row) => row.id),
      }));
    } else {
      // Pick the page and count the matches in one pass over bare ids, then
      // load the listed fields for that page only.
      const deduped = db
        .selectDistinctOn([emailMessages.gmailMessageId], {
          id: emailMessages.id,
          sentAt: emailMessages.sentAt,
        })
        .from(emailMessages)
        .where(where)
        .orderBy(...canonicalOrder)
        .as("deduped");
      const pageRows = await db
        .select({
          id: deduped.id,
          total: sql<number>`count(*) over ()`.mapWith(Number),
        })
        .from(deduped)
        .orderBy(desc(deduped.sentAt), deduped.id)
        .limit(limit)
        .offset(offset);
      // The window count travels on the rows, so a page past the end has none.
      total = pageRows[0]?.total ?? (offset
        ? await db.select({ value: count() }).from(deduped).then((r) => Number(r[0]?.value ?? 0))
        : 0);
      ids = pageRows.map((row) => row.id);
    }
    const byId = new Map((ids.length
      ? await db
          .select(selectedFields)
          .from(emailMessages)
          .where(inArray(emailMessages.id, ids))
      : []).map((row) => [row.id, row]));
    const rows = ids.flatMap((id) => byId.get(id) ?? []);
    const [trackingMap, responseInternalDomains, knownSenders] = await Promise.all([
      computeTracking(rows, {
        personId: q.personId,
        organizationId: q.organizationId,
        householdId: q.householdId,
      }),
      internalDomains ? Promise.resolve(internalDomains) : loadInternalDomains(),
      knownSenderAddresses(rows.map((row) => row.fromEmail)),
    ]);
    const data = rows.map((r) => {
      const t = trackingMap.get(r.id);
      const isInternalSender = isInternalEmailAddress(
        r.fromEmail,
          responseInternalDomains,
      );
      const isKnownSender = knownSenders.has(
        r.fromEmail?.trim().toLowerCase() ?? "",
      );
      return t
        ? { ...r, ...t, isInternalSender, isKnownSender }
        : {
            ...r,
            isInternalSender,
            isKnownSender,
            isTracked: false,
            trackingTotalViews: null,
            trackingLastOpenedAt: null,
          };
    });
    res.json({ data, pagination: { page, limit, total, totalIsMinimum } });
  }),
);

router.get(
  "/email-messages/:id",
  asyncHandler(async (req, res) => {
    const user = getAppUser(req);
    if (!user) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    const row = await db
      .select()
      .from(emailMessages)
      .where(and(eq(emailMessages.id, paramId(req)), visibleToCaller(user.id)))
      .then((r) => r[0]);
    if (!row) return notFound(res, "email message");
    const [internalDomains, knownSenders] = await Promise.all([
      loadInternalDomains(),
      knownSenderAddresses([row.fromEmail]),
    ]);
    const atts = await db
      .select({
        id: emailAttachments.id,
        filename: emailAttachments.filename,
        mimeType: emailAttachments.mimeType,
        sizeBytes: emailAttachments.sizeBytes,
        gmailAttachmentId: emailAttachments.gmailAttachmentId,
      })
      .from(emailAttachments)
      .where(eq(emailAttachments.emailMessageId, row.id));
    res.json({
      ...row,
      isInternalSender: isInternalEmailAddress(row.fromEmail, internalDomains),
      isKnownSender: knownSenders.has(
        row.fromEmail?.trim().toLowerCase() ?? "",
      ),
      attachments: atts,
    });
  }),
);

router.patch(
  "/email-messages/:id/privacy",
  asyncHandler(async (req, res) => {
    const user = getAppUser(req);
    if (!user) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    const body = parseOrBadRequest(
      UpdateEmailMessagePrivacyBody,
      req.body,
      res,
    );
    if (!body) return;
    // Owner-only check: the WHERE clause restricts the UPDATE to
    // rows where mailbox_user_id matches the caller. A non-owner
    // hitting this endpoint gets 404 (we don't reveal the row's
    // existence — same behavior as a private message they can't
    // see in the list).
    const [row] = await db
      .update(emailMessages)
      .set({
        isPrivate: body.isPrivate,
        privateSetByUserId: user.id,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(emailMessages.id, paramId(req)),
          eq(emailMessages.mailboxUserId, user.id),
        ),
      )
      .returning();
    if (!row) return notFound(res, "email message");
    const [internalDomains, knownSenders] = await Promise.all([
      loadInternalDomains(),
      knownSenderAddresses([row.fromEmail]),
    ]);
    res.json({
      ...row,
      isInternalSender: isInternalEmailAddress(row.fromEmail, internalDomains),
      isKnownSender: knownSenders.has(
        row.fromEmail?.trim().toLowerCase() ?? "",
      ),
    });
  }),
);

export default router;
