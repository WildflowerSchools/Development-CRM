import type { ChiefMcpRole } from "./chiefOfStaffPrincipal";
import { CHIEF_TOOLS } from "./chiefOfStaffSchemas";
import { CHIEF_WRITE_TOOLS } from "./chiefOfStaffWrites";
import { CHIEF_FEEDBACK_TOOLS } from "./chiefFeedback";
import { CHIEF_DATA_CONVERSION_TOOLS } from "./chiefDataConversions";
import { CHIEF_LOOKUP_TOOLS } from "./chiefLookupReads";
import { CHIEF_RECONCILIATION_TOOLS } from "./chiefReconciliationTools";
import { chiefActionToolsForRole } from "./chiefAppActions";

/**
 * Per-person connector tools by role. Reconciliation tools are listed for
 * every connector role (admin, team member, finance); QuickBooks-side writes
 * keep the finance rule inside the command. Every tool runs as the signed-in
 * CRM user; there is no shared or service sign-in.
 */
export function chiefToolsForRole(role: ChiefMcpRole) {
  const actions = chiefActionToolsForRole(role);
  return role === "admin"
    ? [...CHIEF_TOOLS, ...CHIEF_LOOKUP_TOOLS, ...CHIEF_WRITE_TOOLS, ...actions, ...CHIEF_RECONCILIATION_TOOLS, ...CHIEF_FEEDBACK_TOOLS, ...CHIEF_DATA_CONVERSION_TOOLS]
    : [...CHIEF_TOOLS, ...CHIEF_LOOKUP_TOOLS, ...CHIEF_WRITE_TOOLS, ...actions, ...CHIEF_RECONCILIATION_TOOLS];
}

export function chiefToolAllowedForRole(role: ChiefMcpRole, name: string): boolean {
  return chiefToolsForRole(role).some((tool) => tool.name === name);
}

