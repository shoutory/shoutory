import { z } from "zod";

export const errorCodeSchema = z.enum([
  "validation_failed",
  "credential_in_url",
  "payload_too_large",
  "unsupported_media_type",
  "not_found",
  "csrf_rejected",
  "unauthenticated",
  "api_key_revoked",
  "api_key_expired",
  "api_key_inactive",
  "invalid_credentials",
  "email_not_verified",
  "forbidden",
  "conflict",
  "precondition_failed",
  "precondition_required",
  "unprocessable_content",
  "limit_reached",
  "invitation_unusable",
  "link_unusable",
  "route_sunset",
  "step_up_required",
  "password_reset_required",
  "sso_required",
  "too_many_requests",
  "service_unavailable",
  "internal_error",
]);

export type ErrorCode = z.infer<typeof errorCodeSchema>;
