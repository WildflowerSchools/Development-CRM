export type AIStage = "provider" | "response_parse" | "proposal_json_parse" | "schema_validation" | "timeout" | "auth";
export class AIOutputError extends Error {
  constructor(readonly stage: AIStage) {
    super("Invalid structured AI response.");
  }
}

/** Only allowlisted scalar diagnostics; never SDK payloads or Zod issues. */
export function aiFailureFields(error: unknown) {
  const status = error && typeof error === "object" && "status" in error &&
    typeof error.status === "number" ? error.status : null;
  return {
    stage: error instanceof AIOutputError ? error.stage :
      status === 401 || status === 403 ? "auth" :
      error instanceof SyntaxError ? "response_parse" : "provider",
    httpStatus: status,
    errClass: error instanceof Error ? error.constructor.name : typeof error,
  };
}
