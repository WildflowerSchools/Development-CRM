import { clerkClient } from "@clerk/express";

export type ClerkIdentity = {
  email: string | null;
  firstName: string | null;
  lastName: string | null;
  displayName: string | null;
};

/** Only the verified primary address can establish identity. Null means lookup failed. */
export async function fetchClerkIdentity(
  clerkId: string,
): Promise<ClerkIdentity | null> {
  try {
    const cu = await clerkClient.users.getUser(clerkId);
    const primaryId = cu.primaryEmailAddressId;
    const primary = cu.emailAddresses.find((e) => e.id === primaryId);
    const email = primary?.verification?.status === "verified" ? primary.emailAddress : null;
    const firstName = cu.firstName?.trim() || null;
    const lastName = cu.lastName?.trim() || null;
    const fullName = [firstName, lastName].filter(Boolean).join(" ").trim();
    const displayName = cu.fullName?.trim() || fullName || null;
    return {
      email: email?.trim() || null,
      firstName,
      lastName,
      displayName,
    };
  } catch {
    return null;
  }
}
