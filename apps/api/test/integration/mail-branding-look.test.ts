import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SealedSecret } from "@shoutory/core/crypto";
import { EnvKeyProvider } from "@shoutory/core/keys";
import { cloneTemplate, readTestEnv, type TestDatabase, withAdminClient } from "@shoutory/db/testing";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { createMailSender } from "../../src/jobs/mail-sender.js";
import { createLogger } from "../../src/logging/logger.js";
import { enqueueMail, type MailInput } from "../../src/mail/enqueue.js";
import { createFsDriver } from "../../src/storage/fs-driver.js";
import { png } from "../support/images.js";
import { type SmtpSink, startSmtpSink } from "../support/smtp-sink.js";

// The look of the mail a client gets from an agency: an accent, the product name and the logo embedded by its content id,
// while the subject and the plain text stay exactly what they are for every client.
const env = readTestEnv();
const keys = new EnvKeyProvider({
  SHOUTORY_ACTIVE_KEY_ID: "k1",
  SHOUTORY_KEK_K1: Buffer.alloc(32, 1).toString("base64"),
});
const pepper = new SealedSecret("look-pepper-for-tests-0123456789abcdef");
const FROM = "Shoutory <noreply@mail.example.test>";
const LINK = "https://app.example.test/portal/open#token=look-link-1";
const CID = "brand-logo@shoutory";

let db: TestDatabase;
let sink: SmtpSink;
let storageDir: string;
let org: string;
let ws: string;
beforeAll(async () => {
  storageDir = await mkdtemp(join(tmpdir(), "shoutory-mail-look-"));
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await withAdminClient(env, db.name, async (admin) => {
    org = (
      await admin.query(
        "INSERT INTO app.organizations (name, slug, type) VALUES ('look', 'look', 'team') RETURNING id",
      )
    ).rows[0].id;
    ws = (
      await admin.query(
        "INSERT INTO app.workspaces (organization_id, name, slug) VALUES ($1, 'look-ws', 'look-ws') RETURNING id",
        [org],
      )
    ).rows[0].id;
  });
});
afterAll(async () => {
  await db.drop();
  await rm(storageDir, { recursive: true, force: true });
});
beforeEach(async () => {
  sink = await startSmtpSink();
  await withAdminClient(env, db.name, async (admin) => {
    await admin.query("DELETE FROM app.email_outbox");
    await admin.query("DELETE FROM app.organization_branding");
  });
});
afterEach(() => sink.close());

interface Look {
  name?: string | null;
  accent?: string | null;
  logo?: Buffer;
  stored?: boolean;
  verified?: boolean;
}
async function brand(look: Look): Promise<void> {
  let logoMedia: string | null = null;
  const { logo } = look;
  if (logo) {
    const media = randomUUID();
    const original = Buffer.from("original with location metadata");
    const key = `ws/${ws}/${media}/1/original`;
    const copy = `ws/${ws}/${media}/1/stripped`;
    if (look.stored !== false) {
      const driver = createFsDriver(storageDir);
      await driver.put(key, new Blob([new Uint8Array(original)]).stream(), 1_000_000);
      await driver.put(copy, new Blob([new Uint8Array(logo)]).stream(), 1_000_000);
    }
    const sha = createHash("sha256").update(media).digest();
    await withAdminClient(env, db.name, async (admin) => {
      await admin.query(
        `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, mime, byte_size, width, height, sha256,
           state, source, created_by)
         VALUES ($1, $2, $3, 'logo.png', 'image/png', $4, 8, 8, $5, 'ready', 'upload', $6)`,
        [media, ws, key, original.length, sha, randomUUID()],
      );
      await admin.query(
        `INSERT INTO app.media_derivatives (workspace_id, media_id, profile, object_key, state, sha256, byte_size)
         VALUES ($1, $2, 'stripped', $3, 'ready', $4, $5)`,
        [ws, media, copy, sha, logo.length],
      );
    });
    logoMedia = media;
  }
  await withAdminClient(env, db.name, (admin) =>
    admin.query(
      `INSERT INTO app.organization_branding (organization_id, product_name, primary_light, on_primary_light,
         primary_dark, on_primary_dark, logo_workspace_id, logo_media_id, sender_address, sender_name,
         sender_verified_at)
       VALUES ($1, $2, $3, '#ffffff', '#8ab4ff', '#101010', $4, $5, 'hello@acme.example.test', 'Acme',
         CASE WHEN $6 THEN now() END)`,
      [
        org,
        look.name === undefined ? "Acme Social" : look.name,
        look.accent === undefined ? "#0b5fd1" : look.accent,
        logoMedia === null ? null : ws,
        logoMedia,
        look.verified ?? false,
      ],
    ),
  );
}
const sender = () =>
  createMailSender({
    pool: db.pool("worker"),
    keys,
    pepper,
    smtpUrl: new SealedSecret(sink.url),
    from: FROM,
    publicOrigin: "https://app.example.test",
    storage: createFsDriver(storageDir),
    logger: createLogger({ secrets: [], stream: { write: () => undefined } }),
  });
const queue = (template: MailInput["template"] = "portal_review") =>
  enqueueMail(
    db.pool("app"),
    { workspaceId: ws, recipient: "client@example.test", template, locale: "en", vars: {}, link: LINK },
    { keys, pepper },
  );
async function sendOne(template?: MailInput["template"]): Promise<string> {
  sink.messages.length = 0;
  await queue(template);
  expect(await sender().tick()).toBe(1);
  return sink.messages[0] ?? "";
}
const header = (message: string, name: string) => new RegExp(`^${name}: (.*)$`, "m").exec(message)?.[1] ?? "";
// The plain text part: from its type line to the next boundary.
const textPart = (message: string) =>
  /Content-Type: text\/plain[\s\S]*?\r\n\r\n([\s\S]*?)\r\n--/.exec(message)?.[1];
const imagePart = (message: string) =>
  // The sink drops a line break after an `=`, which can be the end of the base64, so the break before the boundary is optional.
  /Content-ID: <brand-logo@shoutory>[\s\S]*?\r\n\r\n([A-Za-z0-9+/=\r\n]+?)(?:\r\n)?--/.exec(message)?.[1];

describe("the logo of a client mail", () => {
  it("is embedded by content id, the HTML names it, and the bytes are the stored logo", async () => {
    const logo = await png();
    await brand({ logo });
    const message = await sendOne();
    expect(message).toContain(`Content-ID: <${CID}>`);
    expect(message).toContain(`cid:${CID}`);
    expect(Buffer.from(imagePart(message)?.replaceAll(/\s/g, "") ?? "", "base64").equals(logo)).toBe(true);
  });

  it("is left out, and the mail still goes, when the stored object is missing", async () => {
    await brand({ logo: await png(), stored: false });
    const message = await sendOne();
    expect([message.includes("Content-ID"), message.includes("cid:")]).toEqual([false, false]);
  });

  it("is not in a mail for an organization with no branding, or in a mail that is not for the client", async () => {
    expect((await sendOne()).includes("Content-ID")).toBe(false);
    await brand({ logo: await png() });
    expect((await sendOne("mail_test")).includes("Content-ID")).toBe(false);
  });
});

describe("the name and the accent of a client mail", () => {
  it("show in the HTML part, with the default sender while the sender is unverified", async () => {
    await brand({ name: "Acme Social", accent: "#0b5fd1", verified: false });
    const message = await sendOne();
    expect(message).toContain("Acme Social");
    expect(message).toContain("#0b5fd1");
    expect(header(message, "From")).toBe(FROM);
  });

  it("show a product name with markup as text", async () => {
    await brand({ name: "<img src=x onerror=alert(1)> & 'q'" });
    const message = await sendOne();
    expect(message).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(message).not.toContain("<img src=x");
  });
});

describe("what the agency cannot change in a client mail", () => {
  it("keeps the subject and the plain text exactly as they are without branding", async () => {
    const plain = await sendOne();
    await brand({ name: "Security notice: claimed by someone else", logo: await png(), verified: true });
    const branded = await sendOne();
    expect([header(branded, "Subject"), textPart(branded)]).toEqual([
      header(plain, "Subject"),
      textPart(plain),
    ]);
    expect(textPart(branded)).toContain(LINK);
  });
});
