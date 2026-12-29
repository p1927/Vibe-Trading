/**
 * The one wording for a `bootstrap_status: "failed"` agent. A pause, stop, restart or dead broker
 * session marks the bootstrap failed so that Resume re-runs it; those read as interrupted, not failed.
 * The server writes every such `bootstrap_error` as "bootstrap interrupted ...".
 */
export function bootstrapFailureLabel(error: string | null | undefined): string {
  return error?.startsWith("bootstrap interrupted") ? "bootstrap interrupted" : "bootstrap failed";
}
