import type { ChiefMcpRole } from "./chiefOfStaffPrincipal";
import { CHIEF_TOOLS } from "./chiefOfStaffSchemas";
import { CHIEF_WRITE_TOOLS } from "./chiefOfStaffWrites";
import { CHIEF_FEEDBACK_TOOLS } from "./chiefFeedback";
import { CHIEF_DATA_CONVERSION_TOOLS } from "./chiefDataConversions";
import { CHIEF_LOOKUP_TOOLS } from "./chiefLookupReads";

export function chiefToolsForRole(role: ChiefMcpRole) {
  return role === "admin"
    ? [...CHIEF_TOOLS, ...CHIEF_LOOKUP_TOOLS, ...CHIEF_WRITE_TOOLS, ...CHIEF_FEEDBACK_TOOLS, ...CHIEF_DATA_CONVERSION_TOOLS]
    : [...CHIEF_TOOLS, ...CHIEF_LOOKUP_TOOLS, ...CHIEF_WRITE_TOOLS];
}

export function chiefToolAllowedForRole(role: ChiefMcpRole, name: string): boolean {
  return chiefToolsForRole(role).some((tool) => tool.name === name);
}

