import { createHmac } from "node:crypto";

export interface WebhookSecrets {
  readonly current: string;
  readonly previous?: string | undefined;
  /** Epoch milliseconds; the previous secret stops signing from this instant on. */
  readonly overlapUntil?: number | undefined;
}

/** The secrets that sign at `now`: the current one, and the previous one only while its overlap lasts. */
export function secretsAt(stored: WebhookSecrets, now: number): string[] {
  const overlapping =
    stored.previous !== undefined && stored.overlapUntil !== undefined && now < stored.overlapUntil;
  return overlapping ? [stored.current, stored.previous as string] : [stored.current];
}

/** `t=<seconds>,v1=<hex>` over `<seconds>.<body>`, one `v1` for each secret. */
export function signatureHeader(input: {
  readonly body: string;
  readonly timestamp: number;
  readonly secrets: readonly string[];
}): string {
  const signed = `${input.timestamp}.${input.body}`;
  const values = input.secrets.map(
    (secret) => `v1=${createHmac("sha256", secret).update(signed).digest("hex")}`,
  );
  return [`t=${input.timestamp}`, ...values].join(",");
}
