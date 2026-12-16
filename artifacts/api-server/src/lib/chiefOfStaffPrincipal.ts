import { db } from "@workspace/db";
import { users, type User } from "@workspace/db/schema";
import { and, eq, isNull } from "drizzle-orm";
import { ActivityMutationError } from "./activityMutations";

export type ChiefMcpRole = "admin" | "team_member" | "finance";
export type ChiefMcpPrincipal = User & { role: ChiefMcpRole };

const allowedRoles = new Set<ChiefMcpRole>(["admin", "team_member", "finance"]);

function assertAllowedUser(user: User | undefined): ChiefMcpPrincipal {
  if (!user || user.archivedAt || !allowedRoles.has(user.role as ChiefMcpRole)) {
    throw new ActivityMutationError(403, "Your CRM account is unavailable for this connector.");
  }
  return user as ChiefMcpPrincipal;
}

/** Resolve an OAuth token's Clerk subject to an already-provisioned active CRM user. */
export async function resolveChiefMcpPrincipal(clerkUserId: string): Promise<ChiefMcpPrincipal> {
  const [user] = await db.select().from(users).where(eq(users.clerkId, clerkUserId)).limit(1);
  return assertAllowedUser(user);
}

/** Recheck an OAuth connector actor inside every write transaction. */
export async function requireActiveChiefMcpPrincipal(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  userId: string,
): Promise<ChiefMcpPrincipal> {
  const [user] = await tx.select().from(users).where(and(eq(users.id, userId), isNull(users.archivedAt))).limit(1);
  return assertAllowedUser(user);
}

