import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { EgressError, wrapNetworkError } from "./errors.js";

const CANARY = "egress-canary&token=1";
const spellings = [
  CANARY,
  encodeURIComponent(CANARY),
  Buffer.from(CANARY).toString("hex"),
  Buffer.from(CANARY).toString("base64"),
  JSON.stringify(CANARY).slice(1, -1),
];

function leakyError(): Error {
  const inner = new Error(`connect ECONNREFUSED https://example.com/v1/post?token=${CANARY}`);
  const outer = new TypeError(`fetch failed: https://example.com/v1/post?token=${CANARY}`, { cause: inner });
  Object.assign(outer, {
    config: { headers: { authorization: `Bearer ${CANARY}` } },
    url: `https://example.com/?t=${CANARY}`,
  });
  return outer;
}

describe("EgressError safe wrapping", () => {
  it("never carries the original error: the canary is absent in every spelling and place", () => {
    const wrapped = wrapNetworkError(leakyError(), "example.com");
    expect(wrapped).toBeInstanceOf(EgressError);
    expect(wrapped.cause).toBeUndefined();
    const shown = [
      wrapped.message,
      wrapped.stack ?? "",
      String(wrapped),
      JSON.stringify(wrapped),
      inspect(wrapped, { depth: 10, showHidden: true }),
    ].join("\n");
    for (const spelling of spellings) expect(shown).not.toContain(spelling);
  });
});

describe("what a network failure says was sent", () => {
  // A reset can arrive after the request was written, so it must never read as "nothing was sent" (an unconfirmed outcome is unknown, never a plain failure).
  // A host or network can also become unreachable on an open socket, so only the failed connect itself says that
  // nothing was sent.
  it.each([
    ["ECONNREFUSED", "refused", "none", "connect"],
    ["EHOSTUNREACH", "connect", "none", "connect"],
    ["ENETUNREACH", "connect", "none", "connect"],
    ["ECONNREFUSED", "refused", "none", "aggregate"],
    ["EHOSTUNREACH", "connect", "none", "aggregate"],
    ["ENETUNREACH", "connect", "none", "aggregate"],
    ["ECONNREFUSED", "refused", "possible", "read"],
    ["EHOSTUNREACH", "connect", "possible", "read"],
    ["ENETUNREACH", "connect", "possible", "read"],
    ["ECONNREFUSED", "refused", "possible", "write"],
    ["EHOSTUNREACH", "connect", "possible", "write"],
    ["ENETUNREACH", "connect", "possible", "write"],
    ["CERT_HAS_EXPIRED", "tls", "none"],
    ["DEPTH_ZERO_SELF_SIGNED_CERT", "tls", "none"],
    ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "tls", "none"],
    ["ERR_TLS_CERT_ALTNAME_INVALID", "tls", "none"],
    ["ERR_TLS_HANDSHAKE_TIMEOUT", "tls", "none"],
    // These can also end a read after the request went out, so the outcome stays open.
    ["ERR_SSL_WRONG_VERSION_NUMBER", "tls", "possible"],
    ["ERR_SSL_SSL/TLS_ALERT_BAD_RECORD_MAC", "tls", "possible"],
    ["ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC", "tls", "possible"],
    ["ERR_TLS_PROTOCOL_VERSION_CONFLICT", "tls", "possible"],
    ["UND_ERR_CONNECT_TIMEOUT", "connect_timeout", "none"],
    ["ENOTFOUND", "dns", "none"],
    ["EAI_AGAIN", "dns", "none"],
    ["ENODATA", "dns", "none"],
    ["ETIMEOUT", "dns", "none"],
    ["ESERVFAIL", "dns", "none"],
    ["ECONNRESET", "network", "possible"],
    ["UND_ERR_HEADERS_TIMEOUT", "timeout", "possible"],
    ["UND_ERR_RES_EXCEEDED_MAX_SIZE", "size_exceeded", "possible"],
  ])("a %s failure is class %s with effect %s (%s)", (code, expectedClass, effect, shape?: string) => {
    const failure =
      shape === "aggregate"
        ? new AggregateError([Object.assign(new Error("failed"), { code, syscall: "connect" })])
        : Object.assign(new Error("failed"), shape === undefined ? {} : { syscall: shape });
    const wrapped = wrapNetworkError(Object.assign(failure, { code }), "example.com");
    expect([wrapped.class, wrapped.effect]).toEqual([expectedClass, effect]);
  });
});
