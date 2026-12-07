import { SealedSecret } from "@shoutory/core/crypto";
import { EnvKeyProvider } from "@shoutory/core/keys";
import { cloneTemplate, readTestEnv, type TestDatabase, withAdminClient } from "@shoutory/db/testing";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { createMailSender } from "../../src/jobs/mail-sender.js";
import { createLogger } from "../../src/logging/logger.js";
import { enqueueMail, type MailInput } from "../../src/mail/enqueue.js";
import { type SmtpSink, startSmtpSink } from "../support/smtp-sink.js";

const env = readTestEnv();
const keys = new EnvKeyProvider({
  SHOUTORY_ACTIVE_KEY_ID: "k1",
  SHOUTORY_KEK_K1: Buffer.alloc(32, 1).toString("base64"),
});
const pepper = new SealedSecret("branding-pepper-for-tests-0123456789ab");
const FROM = "Shoutory <noreply@mail.example.test>";
const LINK = "https://app.example.test/portal/open#token=branding-link-1";
const BRANDED = "hello@acme.example.test";

let db: TestDatabase;
let sink: SmtpSink;
let org: string;
let ws: string;
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await withAdminClient(env, db.name, async (admin) => {
    org = (
      await admin.query(
        "INSERT INTO app.organizations (name, slug, type) VALUES ('mail-brand', 'mail-brand', 'team') RETURNING id",
      )
    ).rows[0].id;
    ws = (
      await admin.query(
        "INSERT INTO app.workspaces (organization_id, name, slug) VALUES ($1, 'mail-brand-ws', 'mail-brand-ws') RETURNING id",
        [org],
      )
    ).rows[0].id;
  });
});
afterAll(() => db.drop());
beforeEach(async () => {
  sink = await startSmtpSink();
  await withAdminClient(env, db.name, async (admin) => {
    await admin.query("DELETE FROM app.email_outbox");
    await admin.query("DELETE FROM app.organization_branding");
  });
});
afterEach(() => sink.close());

const brand = (o: { verified: boolean; address?: string; name?: string | null }) =>
  withAdminClient(env, db.name, (admin) =>
    admin.query(
      `INSERT INTO app.organization_branding (organization_id, sender_address, sender_name, sender_verified_at)
       VALUES ($1, $2, $3, CASE WHEN $4 THEN now() END)`,
      [org, o.address ?? BRANDED, o.name === undefined ? "Acme Social" : o.name, o.verified],
    ),
  );
const sender = () =>
  createMailSender({
    pool: db.pool("worker"),
    keys,
    pepper,
    smtpUrl: new SealedSecret(sink.url),
    from: FROM,
    publicOrigin: "https://app.example.test",
    logger: createLogger({ secrets: [], stream: { write: () => undefined } }),
  });
let counter = 0;
const queue = (template: MailInput["template"] = "portal_review") =>
  enqueueMail(
    db.pool("app"),
    {
      workspaceId: ws,
      recipient: `client-${++counter}@example.test`,
      template,
      locale: "en",
      vars: {},
      link: LINK,
    },
    { keys, pepper },
  );
const fromHeader = (message: string | undefined) => /^From: (.*)$/m.exec(message ?? "")?.[1] ?? "";
const verifiedAt = async () =>
  (
    await withAdminClient(env, db.name, (admin) =>
      admin.query("SELECT sender_verified_at FROM app.organization_branding WHERE organization_id = $1", [
        org,
      ]),
    )
  ).rows[0]?.sender_verified_at as Date | null | undefined;
const stateOf = async (id: string) =>
  (
    await withAdminClient(env, db.name, (admin) =>
      admin.query("SELECT state, attempts FROM app.email_outbox WHERE id = $1", [id]),
    )
  ).rows[0] as { state: string; attempts: number };

describe("the From of a client mail", () => {
  it("an unverified sender falls back to the default sender", async () => {
    await brand({ verified: false });
    expect(await queue()).toBeTruthy();
    expect(await sender().tick()).toBe(1);
    expect([sink.senders, fromHeader(sink.messages[0])]).toEqual([["noreply@mail.example.test"], FROM]);
  });

  it("a verified sender is the From address and the envelope sender, with its display name", async () => {
    await brand({ verified: true });
    await queue();
    expect(await sender().tick()).toBe(1);
    expect(sink.senders).toEqual([BRANDED]);
    expect(fromHeader(sink.messages[0])).toBe(`Acme Social <${BRANDED}>`);
  });

  it("a verified sender with no display name is the bare address", async () => {
    await brand({ verified: true, name: null });
    await queue();
    await sender().tick();
    expect(fromHeader(sink.messages[0])).toBe(BRANDED);
  });

  it("every mail reads the sender again: it is the default once the address is no longer verified", async () => {
    await brand({ verified: true });
    const worker = sender();
    await queue();
    await worker.tick();
    await withAdminClient(env, db.name, (admin) =>
      admin.query("UPDATE app.organization_branding SET sender_verified_at = NULL"),
    );
    await queue();
    await worker.tick();
    expect(sink.senders).toEqual([BRANDED, "noreply@mail.example.test"]);
  });

  it("a mail that is not for the client keeps the default sender, even with a verified sender", async () => {
    await brand({ verified: true });
    await queue("mail_test");
    await sender().tick();
    expect(sink.senders).toEqual(["noreply@mail.example.test"]);
  });

  it("a workspace of an organization with no branding row uses the default sender", async () => {
    await queue();
    await sender().tick();
    expect(sink.senders).toEqual(["noreply@mail.example.test"]);
  });
});

describe("a relay that refuses the branded sender", () => {
  it("clears the verified time and sends the same mail once more with the default sender", async () => {
    await brand({ verified: true });
    sink.refuseSender = "acme.example.test";
    const id = await queue();
    expect(await sender().tick()).toBe(1);
    expect(sink.senders).toEqual([BRANDED, "noreply@mail.example.test"]);
    expect(fromHeader(sink.messages[0])).toBe(FROM);
    expect([await verifiedAt(), await stateOf(id)]).toEqual([null, { state: "sent", attempts: 1 }]);
  });

  it("does not retry again when the default sender is refused too", async () => {
    await brand({ verified: true });
    sink.refuseSender = "example.test";
    const id = await queue();
    expect(await sender().tick()).toBe(0);
    expect(sink.senders).toHaveLength(2);
    expect([(await verifiedAt()) !== null, (await stateOf(id)).state]).toEqual([true, "pending"]);
  });

  it.each([
    [
      "a temporary refusal of the sender",
      () => {
        sink.refuseSender = "acme.example.test";
        sink.senderReply = "451 4.7.1 try later";
      },
    ],
    [
      "another permanent refusal of the sender",
      () => {
        sink.refuseSender = "acme.example.test";
        sink.senderReply = "552 5.3.4 message too big";
      },
    ],
    [
      "a refused recipient",
      () => {
        sink.refuseRecipient = true;
      },
    ],
  ])("%s does not clear the verified time or change the sender", async (_what, arrange) => {
    await brand({ verified: true });
    arrange();
    const id = await queue();
    expect(await sender().tick()).toBe(0);
    expect(sink.senders).toEqual([BRANDED]);
    expect([(await verifiedAt()) !== null, (await stateOf(id)).state]).toEqual([true, "pending"]);
  });
});
