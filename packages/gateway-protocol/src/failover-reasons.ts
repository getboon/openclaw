export const FAILOVER_REASONS = [
  "auth",
  "auth_permanent",
  "format",
  "rate_limit",
  "overloaded",
  "billing",
  "server_error",
  "timeout",
  "tls_certificate",
  "context_overflow",
  "model_not_found",
  "session_expired",
  "empty_response",
  "no_error_details",
  // A CDN/WAF edge block (Cloudflare, Render) relayed by the gateway instead of a
  // real provider response. Content-based and deterministic, so it is terminal
  // (surface_error, never rotate_profile/fallback_model) and distinct from "auth".
  "edge_blocked",
  "unclassified",
  "unknown",
] as const;

export type FailoverReason = (typeof FAILOVER_REASONS)[number];
