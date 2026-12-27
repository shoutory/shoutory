import { EnvKeyProvider } from "@shoutory/core/keys";
import { describe, expect, it } from "vitest";
import { createLogger } from "./logger.js";
import { collectSecrets } from "./scrub.js";

describe("collectSecrets", () => {
  it("takes set secret variables, every KEK and the decoded URL password, and skips short values", () => {
    const secrets = collectSecrets({
      SHOUTORY_HMAC_PEPPER: "planted-pepper-value-0001",
      SHOUTORY_SESSION_SECRET: "short",
      SHOUTORY_KEK_ONE: "planted-kek-value-0001",
      SHOUTORY_SMTP_URL: "smtps://mailer:p%40ss-word-0001@mail.example.test:465",
      SHOUTORY_DATABASE_URL_APP: "postgres://app:db-password-0001@db.example.test/shoutory",
      SHOUTORY_DATABASE_PASSWORD_APP: "",
      SHOUTORY_S3_ACCESS_KEY_ID: "planted-s3-access-value",
      SHOUTORY_S3_SECRET_ACCESS_KEY: "planted-s3-secret-value",
    });
    expect(secrets.sort()).toEqual(
      [
        "db-password-0001",
        "p@ss-word-0001",
        "planted-kek-value-0001",
        "planted-pepper-value-0001",
        "planted-s3-access-value",
        "planted-s3-secret-value",
        "postgres://app:db-password-0001@db.example.test/shoutory",
        "smtps://mailer:p%40ss-word-0001@mail.example.test:465",
      ].sort(),
    );
  });

  it.each([["OTEL_EXPORTER_OTLP_HEADERS"], ["OTEL_EXPORTER_OTLP_TRACES_HEADERS"]])(
    "a header-value canary in %s is collected and absent from every logged line",
    (name) => {
      const env = { [name]: "authorization=Bearer%20header-canary-0001,x-api-key=other-canary-0002" };
      const secrets = collectSecrets(env);
      expect(secrets).toEqual(expect.arrayContaining(["Bearer header-canary-0001", "other-canary-0002"]));
      const lines: string[] = [];
      const logger = createLogger({ secrets, stream: { write: (line) => void lines.push(line) } });
      logger.info({ note: "Bearer header-canary-0001 and other-canary-0002" }, "header values");
      expect(lines.join("")).not.toMatch(/header-canary-0001|other-canary-0002/);
    },
  );

  it.each(
    ["OWNER", "APP", "WORKER", "AUTH", "READONLY"].flatMap((role) => [
      [
        `SHOUTORY_DATABASE_URL_${role}`,
        `postgres://${role.toLowerCase()}:planted-db-${role}@db.example.test/shoutory`,
      ],
      [`SHOUTORY_DATABASE_PASSWORD_${role}`, `planted-role-password-${role}`],
    ]),
  )("collects %s so the logger never prints it", (name, value) => {
    expect(collectSecrets({ [name as string]: value })).toContain(value);
  });
});

describe("a key ring supplied by a loader", () => {
  const first = Buffer.alloc(32, 7).toString("base64");
  const retired = Buffer.alloc(32, 9).toString("base64");
  const ring = new EnvKeyProvider({
    SHOUTORY_ACTIVE_KEY_ID: "k1",
    SHOUTORY_KEK_K1: first,
    SHOUTORY_KEK_OLD_1: retired,
  });

  it("is collected with no key variable in the environment, every loaded KEK as its base64 string", () => {
    expect(collectSecrets({}, ring).sort()).toEqual([first, retired].sort());
  });

  it.each([
    ["raw", (v: string) => v],
    ["percent-encoded", (v: string) => encodeURIComponent(v)],
    ["hex", (v: string) => Buffer.from(v).toString("hex")],
    ["base64", (v: string) => Buffer.from(v).toString("base64")],
    ["JSON-escaped", (v: string) => JSON.stringify(v).slice(1, -1)],
  ])("never lets a KEK reach a logged line in its %s form", (_name, spell) => {
    const lines: string[] = [];
    const logger = createLogger({
      secrets: collectSecrets({}, ring),
      stream: { write: (line) => void lines.push(line) },
    });
    logger.info({ note: `${spell(first)} and ${spell(retired)}` }, `${spell(first)} ${spell(retired)}`);
    const printed = lines.join("");
    expect(printed).toContain("[Redacted]");
    for (const kek of [first, retired]) expect(printed).not.toContain(spell(kek));
  });
});

describe("a Bearer header value", () => {
  it("masks its token alone in a logged line", () => {
    const secrets = collectSecrets({
      OTEL_EXPORTER_OTLP_HEADERS: "Authorization=Bearer%20token-only-canary-0001",
    });
    const lines: string[] = [];
    const logger = createLogger({ secrets, stream: { write: (line) => void lines.push(line) } });
    logger.info({ note: "sent token-only-canary-0001 upstream" }, "token part");
    expect(lines.join("")).not.toContain("token-only-canary-0001");
  });
});

// A key is recognised by its shape, so it stays out of a line under any field name, inside longer text, in the message
// and in an error; a value with a wrong checksum has the same shape and goes with it.
const KEY_SHAPES = [
  ["a full key", "shy_ABCDEFGHIJKLMNOP_secret-part-for-log-tests-0123456789abcdefghiJKLMNO"],
  ["a key with a wrong checksum", "shy_ABCDEFGHIJKLMNOP_secret-part-for-log-tests-0123456789abcdefghiAAAAAA"],
  ["a key cut off 20 characters after the prefix", "shy_ABCDEFGHIJKLMNOP_sec"],
  ["the secret part of a key alone", "secret-part-for-log-tests-0123456789abcdefg"],
] as const;

describe("a sign-in code and an app's private key", () => {
  const canary = 'canary step/up+"code" 0001';
  const forms = [
    ["raw", canary],
    ["percent-encoded", encodeURIComponent(canary)],
    ["hex", Buffer.from(canary).toString("hex")],
    ["base64", Buffer.from(canary).toString("base64")],
    ["JSON-escaped", JSON.stringify(canary).slice(1, -1)],
  ] as const;

  it.each(
    ["code", "private_key", "privateKey"].flatMap((name) =>
      forms.map(([form, value]) => [name, form, value]),
    ),
  )("never logs the %s field, %s", (name, _form, value) => {
    const lines: string[] = [];
    const logger = createLogger({ secrets: [], stream: { write: (line) => void lines.push(line) } });
    logger.info({ body: { [String(name)]: value } }, "a request body");
    expect(JSON.parse(lines.join("")).body).toEqual({ [String(name)]: "[Redacted]" });
  });

  const logged = (fields: object) => {
    const lines: string[] = [];
    const logger = createLogger({ secrets: [], stream: { write: (line) => void lines.push(line) } });
    logger.error(fields, "request failed");
    return JSON.parse(lines.join(""));
  };

  it("keeps an error's own code, on the error and on the line that carries it", () => {
    const refused = Object.assign(new Error("duplicate key"), { code: "23505" });
    const line = logged({ code: "conflict", err: refused });
    expect([line.code, line.err.code]).toEqual(["conflict", "23505"]);
  });

  it("hides a code in a body or details that hangs on an error", () => {
    const hung = Object.assign(new Error("refused"), { cause: { body: { code: canary } } });
    const line = logged({ code: "conflict", details: { code: canary }, err: hung });
    expect([line.details.code, line.err.cause.body.code]).toEqual(["[Redacted]", "[Redacted]"]);
  });
});

describe("an API key value", () => {
  it.each(KEY_SHAPES)(
    "is redacted from %s under any field name, in text, in the message and in an error",
    (_name, key) => {
      const lines: string[] = [];
      const logger = createLogger({ secrets: [], stream: { write: (line) => void lines.push(line) } });
      logger.info(
        {
          anything: key,
          nested: { deeper: [key] },
          note: `sent ${key} upstream`,
          err: new Error(`refused ${key}`),
        },
        `got ${key}`,
      );
      expect(lines.join("")).not.toContain(key);
      expect(lines.join("")).not.toContain(key.slice(5));
    },
  );
});
