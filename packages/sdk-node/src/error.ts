/** What a failed write may have done: `none` is certain, `unknown` means look before trying again. */
export type Outcome = "none" | "unknown";

export interface Failed {
  readonly status?: number | undefined;
  readonly code?: string | undefined;
  readonly requestId?: string | undefined;
  readonly details?: Readonly<Record<string, unknown>> | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly outcome?: Outcome | undefined;
}

/** Every failure of this client. It holds neither the API key, a request header nor an upload address. */
export class ShoutoryError extends Error {
  override readonly name = "ShoutoryError";
  readonly status: number | undefined;
  readonly code: string | undefined;
  readonly requestId: string | undefined;
  readonly details: Readonly<Record<string, unknown>> | undefined;
  /** The key the write was sent with: repeating it with the same key within 24 hours is safe. */
  readonly idempotencyKey: string | undefined;
  readonly outcome: Outcome | undefined;

  constructor(message: string, failed: Failed = {}) {
    super(message);
    this.status = failed.status;
    this.code = failed.code;
    this.requestId = failed.requestId;
    this.details = failed.details;
    this.idempotencyKey = failed.idempotencyKey;
    this.outcome = failed.outcome;
  }
}
