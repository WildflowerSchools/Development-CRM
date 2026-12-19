import type { RequestHandler } from "express";
import { getAuth } from "@clerk/express";
import { db } from "@workspace/db";
import { users, type User } from "@workspace/db/schema";
import { eq, sql } from "drizzle-orm";
import { setAppUser } from "../lib/appRequest";
import { fetchClerkIdentity, type ClerkIdentity } from "../lib/clerkIdentity";

/**
 * Minimal persistence surface the auth resolver needs. Declared here so the
 * branch logic (find-by-clerkId → adopt-seeded-row-by-email)
 * can be unit-tested against a fake instead of the real Drizzle/Postgres db.
 */
export interface UserRepo {
  findByClerkId(clerkId: string): Promise<User | undefined>;
  findByEmail(email: string): Promise<User | undefined>;
  /**
   * Claim a pre-seeded row by stamping it with the Clerk id, filling in any
   * missing identity fields (name) from Clerk without clobbering existing ones.
   */
  adoptByEmail(
    existing: User,
    clerkId: string,
    identity: ClerkIdentity | null,
  ): Promise<User | undefined>;
}

/** Resolves a user's real identity from Clerk. Injectable for testing. */
export type ClerkIdentityFetcher = (
  clerkId: string,
) => Promise<ClerkIdentity | null>;

export type AuthResult =
  | { ok: true; user: User }
  | { ok: false; status: 401 | 403 | 500 | 503; error: string; cause?: unknown };

/**
 * Resolve the application user for an authenticated Clerk session.
 *
 * Returning users keep their assigned permissions. Only an active profile
 * created by an administrator can be claimed on first sign-in.
 */
export async function resolveAuthenticatedUser(
  clerkId: string,
  _claimEmail: string | undefined,
  repo: UserRepo,
  identityFetcher: ClerkIdentityFetcher = fetchClerkIdentity,
): Promise<AuthResult> {
  try {
    let user = await repo.findByClerkId(clerkId);

    if (!user) {
      const identity = await identityFetcher(clerkId);
      if (!identity) return { ok: false, status: 503, error: "auth_unavailable" };
      const email = identity.email?.trim().toLowerCase();
      const denied = { ok: false, status: 403, error: "invitation_required" } as const;
      if (!email) return denied;
      const existing = await repo.findByEmail(email);
      if (existing?.archivedAt) return { ok: false, status: 403, error: "user_archived" };
      if (existing?.clerkId === clerkId) {
        user = existing;
      } else {
        if (!existing) return denied;
        const pending = existing.clerkId === `pending_${existing.id}`;
        // Only explicitly approved historical owners may claim an imported profile.
        // Never treat an arbitrary matching address as permission to replace a binding.
        const approvedOwner = existing.role === "team_member" &&
          existing.clerkId === `placeholder:${email}` &&
          /^[^@\s]+@wildflowerschools\.org$/.test(email) &&
          (process.env.CRM_LEGACY_OWNER_EMAILS ?? "").split(",")
            .some(entry => entry.trim().toLowerCase() === email);
        if (!pending && !approvedOwner) return denied;
        // Parallel first requests may race. Only accept a winner with the same identity.
        user = await repo.adoptByEmail(existing, clerkId, identity)
          ?? await repo.findByClerkId(clerkId);
        if (!user || user.id !== existing.id || user.clerkId !== clerkId) return denied;
      }
    }

    // Deny archived users at the auth boundary. The Google SSO restriction to
    // @wildflowerschools.org is the primary access gate, but archive is
    // defense-in-depth: an admin can immediately revoke a team member's access
    // without waiting on Google Workspace propagation, and it also blocks any
    // pre-seeded placeholder rows that were archived before being claimed.
    if (user.archivedAt) {
      return { ok: false, status: 403, error: "user_archived" };
    }

    return { ok: true, user };
  } catch (cause) {
    // The only remaining throw surface here is a database error while looking
    // up / adopting the users row (fetchClerkIdentity already
    // swallows its own failures). A transient DB hiccup must NOT surface as a
    // page-breaking bare 500 that blocks an already-provisioned returning user
    // from a whole page (e.g. the FY Report). Report it as a retryable 503 so
    // the client can back off and recover; the returning-user fast path still
    // never touches the Clerk backend. 401 (no token) and 403 (archived) are
    // explicit returns above and are unaffected.
    return { ok: false, status: 503, error: "auth_unavailable", cause };
  }
}

/** Real Drizzle/Postgres-backed implementation of {@link UserRepo}. */
const dbUserRepo: UserRepo = {
  findByClerkId: (clerkId) =>
    db
      .select()
      .from(users)
      .where(eq(users.clerkId, clerkId))
      .then((rows) => rows[0]),
  findByEmail: (email) =>
    db
      .select()
      .from(users)
      .where(sql`lower(${users.email}) = ${email.toLowerCase()}`)
      .limit(2)
      .then((rows) => {
        // Legacy seeded rows may preserve email capitalization. Never choose
        // arbitrarily if historical duplicates differ only by case.
        if (rows.length > 1) throw new Error("Ambiguous CRM user email");
        return rows[0];
      }),
  adoptByEmail: (existing, clerkId, identity) =>
    db
      .update(users)
      .set({
        clerkId,
        // Fill in any missing identity fields from Clerk, but don't clobber
        // a name the row already has.
        firstName: existing.firstName ?? identity?.firstName ?? null,
        lastName: existing.lastName ?? identity?.lastName ?? null,
        displayName: existing.displayName ?? identity?.displayName ?? null,
        updatedAt: new Date(),
      })
      .where(sql`${users.id} = ${existing.id} AND ${users.clerkId} = ${existing.clerkId}
        AND ${users.email} = ${existing.email} AND ${users.role} = ${existing.role}
        AND ${users.archivedAt} IS NULL`)
      .returning()
      .then((rows) => rows[0]),
};

export const requireAuth: RequestHandler = async (req, res, next) => {
  try {
    const auth = getAuth(req);
    if (!auth.userId) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }

    const claimEmail = auth.sessionClaims?.email as string | undefined;
    const result = await resolveAuthenticatedUser(
      auth.userId,
      claimEmail,
      dbUserRepo,
    );

    if (!result.ok) {
      // Capture the exact underlying error for a transient (503) failure so
      // the origin is recorded server-side instead of vanishing into a bare
      // 500 — this is the failure surface that previously broke the FY Report.
      if (result.status === 503) {
        (
          req as unknown as { log?: { error: (...a: unknown[]) => void } }
        ).log?.error({ err: result.cause }, "Auth resolution failed (transient)");
      }
      res.status(result.status).json({ error: result.error });
      return;
    }

    setAppUser(req, result.user);
    // Read-only is an application-wide role, not a UI convention. Keep this
    // narrow list of self-service writes available while denying every other
    // state change after authentication has resolved the CRM user.
    const pathname = req.path;
    const allowReadOnlyWrite =
      pathname.startsWith("/saved-views") ||
      pathname === "/feedback";
    if (
      result.user.role === "read_only" &&
      !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
      !allowReadOnlyWrite
    ) {
      res.status(403).json({ error: "read_only", message: "This CRM account has read-only access." });
      return;
    }
    next();
  } catch (err) {
    next(err);
  }
};
