import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { secretsAt, signatureHeader } from "./sign.js";

const BODY = '{"id":"event-1","type":"webhook.test"}';
const SECRET = "webhook-vector-secret-1";
const hmac = (secret: string, t: number, body: string) =>
  createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");

describe("the signature header", () => {
  it("equals the published vector: t=<ts>,v1=<hex> over <ts>.<body>", () => {
    expect(signatureHeader({ body: BODY, timestamp: 1_700_000_000, secrets: [SECRET] })).toBe(
      "t=1700000000,v1=af417be9317986afd0003661f028c12850f695d9269d2afcd77519f67da167cf",
    );
  });

  it("fails for a changed body, a changed timestamp and another secret", () => {
    const header = signatureHeader({ body: BODY, timestamp: 1_700_000_000, secrets: [SECRET] });
    for (const changed of [
      signatureHeader({ body: `${BODY} `, timestamp: 1_700_000_000, secrets: [SECRET] }),
      signatureHeader({ body: BODY, timestamp: 1_700_000_001, secrets: [SECRET] }),
      signatureHeader({ body: BODY, timestamp: 1_700_000_000, secrets: ["another-secret"] }),
    ])
      expect(changed).not.toBe(header);
  });
});

describe("which secrets sign while a rotation overlaps", () => {
  const T0 = Date.parse("2026-12-22T10:00:00Z");
  const HOUR = 3_600_000;
  const stored = { current: "current-secret-1", previous: "previous-secret-1", overlapUntil: T0 + 24 * HOUR };

  it("signs with both secrets during the overlap: two v1 values", () => {
    const header = signatureHeader({ body: BODY, timestamp: 1, secrets: secretsAt(stored, T0 + 23 * HOUR) });
    expect(header.match(/v1=/g)).toHaveLength(2);
    expect(header).toContain(`v1=${hmac("previous-secret-1", 1, BODY)}`);
  });

  it("signs with the current secret only from overlap_until on: the rotated-out secret no longer verifies", () => {
    for (const at of [T0 + 24 * HOUR, T0 + 25 * HOUR]) {
      const header = signatureHeader({ body: BODY, timestamp: 1, secrets: secretsAt(stored, at) });
      expect(header.match(/v1=/g)).toHaveLength(1);
      expect(header).toContain(`v1=${hmac("current-secret-1", 1, BODY)}`);
      expect(header).not.toContain(hmac("previous-secret-1", 1, BODY));
    }
  });

  it("signs with the current secret only when there is no previous secret", () => {
    expect(secretsAt({ current: "current-secret-1" }, T0)).toEqual(["current-secret-1"]);
  });
});
