import { describe, it, expect, vi } from "vitest";
import {
  resolveAuthenticatedUser,
  type UserRepo,
} from "../middlewares/requireAuth";
import type { ClerkIdentity } from "../lib/clerkIdentity";
import type { User } from "@workspace/db/schema";

function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: "u_seed",
    clerkId: "clerk_seed",
    email: "person@wildflowerschools.org",
    firstName: null,
    lastName: null,
    displayName: null,
    role: "team_member",
    defaultFund: null,
    emailSyncMode: "full",
    extensionToken: null,
    archivedAt: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  };
}

/**
 * In-memory UserRepo backed by a list of seeded rows. Records every call so
 * tests can assert which branch fired (adopt vs provision) and applies the
 * same name-filling semantics as the real Drizzle repo.
 */
function makeRepo(seed: User[] = []) {
  const rows = [...seed];
  const calls = {
    findByClerkId: 0,
    findByEmail: 0,
    adoptByEmail: 0,
  };
  const repo: UserRepo = {
    async findByClerkId(clerkId) {
      calls.findByClerkId++;
      return rows.find((r) => r.clerkId === clerkId);
    },
    async findByEmail(email) {
      calls.findByEmail++;
      return rows.find((r) => r.email.toLowerCase() === email.toLowerCase());
    },
    async adoptByEmail(existing, clerkId, identity) {
      calls.adoptByEmail++;
      const row = rows.find((r) => r.id === existing.id);
      if (!row) throw new Error("row not found");
      row.clerkId = clerkId;
      row.firstName = row.firstName ?? identity?.firstName ?? null;
      row.lastName = row.lastName ?? identity?.lastName ?? null;
      row.displayName = row.displayName ?? identity?.displayName ?? null;
      row.updatedAt = new Date();
      return row;
    },

  };
  return { repo, calls, rows };
}

/** Stub Clerk identity fetcher returning the given email + optional name. */
function identityFetcherFor(
  email: string,
  name?: { firstName?: string; lastName?: string; displayName?: string },
) {
  return async (): Promise<ClerkIdentity> => ({
    email,
    firstName: name?.firstName ?? null,
    lastName: name?.lastName ?? null,
    displayName: name?.displayName ?? null,
  });
}

describe("resolveAuthenticatedUser", () => {
  it("adopts an admin-added profile on mixed-case first Google sign-in and preserves its role", async () => {
    const seeded = makeUser({ clerkId: "pending_u_seed", email: "PERSON@wildflowerschools.org", role: "finance" });
    const { repo, calls } = makeRepo([seeded]);
    const result = await resolveAuthenticatedUser("clerk_new", undefined, repo,
      identityFetcherFor("Person@WildflowerSchools.org"));
    expect(result).toMatchObject({ ok: true, user: { id: seeded.id, role: "finance" } });
    expect(calls.adoptByEmail).toBe(1);
  });
  it("returns the existing row by clerkId without touching email branches", async () => {
    const existing = makeUser({ id: "u1", clerkId: "clerk_known" });
    const { repo, calls } = makeRepo([existing]);

    const result = await resolveAuthenticatedUser(
      "clerk_known",
      undefined,
      repo,
      identityFetcherFor("should.not.be.used@wildflowerschools.org"),
    );

    expect(result).toEqual({ ok: true, user: existing });
    expect(calls.findByEmail).toBe(0);
    expect(calls.adoptByEmail).toBe(0);
  });

  it("adopts a seeded row when the resolved email matches (Clerk lookup stubbed)", async () => {
    const seeded = makeUser({
      id: "u_seed",
      clerkId: "pending_u_seed",
      email: "erica.cantoni@wildflowerschools.org",
    });
    const { repo, calls, rows } = makeRepo([seeded]);

    const result = await resolveAuthenticatedUser(
      "clerk_new_session",
      undefined, // no claim email → forces the Clerk backend lookup
      repo,
      identityFetcherFor("erica.cantoni@wildflowerschools.org", {
        firstName: "Erica",
        lastName: "Cantoni",
        displayName: "Erica Cantoni",
      }),
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.user.id).toBe("u_seed");
      expect(result.user.clerkId).toBe("clerk_new_session");
      // Name was backfilled from Clerk during adoption.
      expect(result.user.displayName).toBe("Erica Cantoni");
    }
    expect(calls.adoptByEmail).toBe(1);
    // The seeded row was claimed, not duplicated.
    expect(rows.length).toBe(1);
  });

  it("denies unknown and unverified identities without creating profiles", async () => {
    const { repo, rows } = makeRepo();
    for (const email of ["new@example.org", ""]) {
      const result = await resolveAuthenticatedUser("new", "trusted@example.org", repo, identityFetcherFor(email));
      expect(result).toMatchObject({ ok: false, status: 403 });
    }
    expect(rows).toHaveLength(0);
    expect(await resolveAuthenticatedUser("new", undefined, repo, async () => null))
      .toMatchObject({ ok: false, status: 503 });
  });

  it("denies an archived seeded row with 403 instead of adopting it", async () => {
    const archived = makeUser({
      id: "u_archived",
      clerkId: "old_clerk",
      email: "retired@wildflowerschools.org",
      archivedAt: new Date("2026-02-01T00:00:00Z"),
    });
    const { repo, calls } = makeRepo([archived]);

    const result = await resolveAuthenticatedUser(
      "clerk_resurrect_attempt",
      undefined,
      repo,
      identityFetcherFor("retired@wildflowerschools.org"),
    );

    expect(result).toEqual({ ok: false, status: 403, error: "user_archived" });
    expect(calls.adoptByEmail).toBe(0);
  });

  it("denies an archived returning user (found by clerkId) with 403", async () => {
    const archived = makeUser({
      id: "u_archived",
      clerkId: "clerk_archived",
      archivedAt: new Date("2026-02-01T00:00:00Z"),
    });
    const { repo } = makeRepo([archived]);

    const result = await resolveAuthenticatedUser(
      "clerk_archived",
      undefined,
      repo,
    );

    expect(result).toEqual({ ok: false, status: 403, error: "user_archived" });
  });

  it("returns a retryable 503 (not a thrown 500) when a DB lookup fails", async () => {
    const { repo } = makeRepo([]);
    const boom = new Error("db connection reset");
    repo.findByClerkId = async () => {
      throw boom;
    };

    const result = await resolveAuthenticatedUser(
      "clerk_transient",
      undefined,
      repo,
      identityFetcherFor("whoever@wildflowerschools.org"),
    );

    expect(result).toEqual({
      ok: false,
      status: 503,
      error: "auth_unavailable",
      cause: boom,
    });
  });

  it("does not touch the Clerk backend on the returning-user fast path", async () => {
    const existing = makeUser({ id: "u1", clerkId: "clerk_known" });
    const { repo } = makeRepo([existing]);
    const identityFetcher = vi.fn(async (): Promise<ClerkIdentity | null> => null);

    const result = await resolveAuthenticatedUser(
      "clerk_known",
      undefined,
      repo,
      identityFetcher,
    );

    expect(result).toEqual({ ok: true, user: existing });
    expect(identityFetcher).not.toHaveBeenCalled();
  });

  it("ignores session email and refuses to overwrite another binding", async () => {
    const seeded = makeUser({ clerkId: "pending_u_seed" });
    const { repo, calls } = makeRepo([seeded]);
    expect(await resolveAuthenticatedUser("new", seeded.email, repo, identityFetcherFor("different@example.org")))
      .toMatchObject({ ok: false, status: 403 });
    seeded.clerkId = "another";
    expect(await resolveAuthenticatedUser("new", undefined, repo, identityFetcherFor(seeded.email)))
      .toMatchObject({ ok: false, status: 403 });
    expect(calls.adoptByEmail).toBe(0);
  });
});

describe("legacy owner first sign-in", () => {
  const email = "example-owner@wildflowerschools.org";
  const marker = "placeholder:" + email;
  async function claim(approved: string, overrides: Partial<User> = {}) {
    vi.stubEnv("CRM_LEGACY_OWNER_EMAILS", approved);
    try {
      const row = makeUser({ email, clerkId: marker, ...overrides });
      const { repo } = makeRepo([row]);
      return await resolveAuthenticatedUser("new-id", undefined, repo, identityFetcherFor(row.email));
    } finally {
      vi.unstubAllEnvs();
    }
  }
  it("preserves the team role and original record for an individually approved owner", async () => {
    expect(await claim("other@wildflowerschools.org, " + email.toUpperCase())).toMatchObject({
      ok: true, user: { id: "u_seed", clerkId: "new-id", role: "team_member" },
    });
  });
  it("fails closed for unlisted, archived, mismatched, privileged or already linked profiles", async () => {
    const denied = { ok: false, status: 403 };
    expect(await claim("")).toMatchObject(denied);
    expect(await claim("other@wildflowerschools.org")).toMatchObject(denied);
    expect(await claim(email, { archivedAt: new Date() })).toMatchObject(denied);
    expect(await claim(email, { clerkId: "placeholder:other@wildflowerschools.org" })).toMatchObject(denied);
    expect(await claim(email, { role: "admin" })).toMatchObject(denied);
    expect(await claim(email, { clerkId: "previous-id" })).toMatchObject(denied);
    expect(await claim("owner@example.org", { email: "owner@example.org", clerkId: "placeholder:owner@example.org" })).toMatchObject(denied);
  });
});
