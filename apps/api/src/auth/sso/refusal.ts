/** Why a company sign-in step was refused. Only the word travels; nothing the provider said is kept in it. */
const SSO_REASONS = [
  "alg_not_allowed",
  "bad_signature",
  "wrong_issuer",
  "wrong_audience",
  "wrong_authorized_party",
  "expired",
  "nonce_missing",
  "nonce_mismatch",
  "subject_missing",
  "issuer_mismatch",
  "redirect_refused",
  "too_large",
  "lookup_failed",
  "endpoint_not_https",
  "endpoint_refused",
  "email_unverified",
  "email_invalid",
  "groups_too_many",
  "groups_too_large",
  "groups_overage",
  "groups_invalid",
  "response_issuer_missing",
  "document_invalid",
  "token_answer_invalid",
] as const;
export type SsoReason = (typeof SSO_REASONS)[number];

export class SsoRefusal extends Error {
  readonly reason: SsoReason;

  constructor(reason: SsoReason) {
    super(`company sign-in refused: ${reason}`);
    this.name = "SsoRefusal";
    this.reason = reason;
  }
}
