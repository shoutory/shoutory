import { type Aad, FORMAT_VERSION, NIL_SCOPE, type SealedSecret, seal } from "@shoutory/core/crypto";
import { pepperDigest } from "@shoutory/core/crypto/digest";
import type { KeyProvider } from "@shoutory/core/keys";
import { z } from "zod";
import { MAIL_LOCALES, QUEUED_TEMPLATE_NAMES, TEMPLATES } from "./templates.js";

const MAX_LINK_LENGTH = 2048;
const MAX_RECIPIENT_LENGTH = 320;

// Ids that enter the AAD are lower-cased, so the AAD always matches the spelling the database stores.
const lowerUuid = z.uuid().transform((value) => value.toLowerCase());

const mailSchema = z.strictObject({
  workspaceId: lowerUuid.nullable(),
  recipient: z.email().max(MAX_RECIPIENT_LENGTH),
  template: z.enum(QUEUED_TEMPLATE_NAMES),
  locale: z.enum(MAIL_LOCALES),
  vars: z.record(z.string(), z.unknown()),
  // Only a template with a sealed link takes one, and it needs one.
  link: z.string().min(1).max(MAX_LINK_LENGTH).optional(),
  // Priority 0 goes first; a digest waits behind sign-in mail with a lower number of attempts.
  priority: z.number().int().min(0).max(9).default(0),
  maxAttempts: z.number().int().min(1).max(5).default(5),
});

export type MailInput = z.input<typeof mailSchema>;

export interface MailDeps {
  readonly keys: KeyProvider;
  readonly pepper: SealedSecret;
  /** Peppers changed away from: a link or a record made with one is still accepted. */
  readonly previousPeppers?: readonly SealedSecret[] | undefined;
}

export const emailLinkAad = (id: string, workspaceId: string | null, generation: number): Aad => ({
  formatVersion: FORMAT_VERSION,
  scopeId: workspaceId ?? NIL_SCOPE,
  ownerId: id,
  credentialKind: "email_link",
  generation,
});

// The purpose separates this digest from the other uses of the pepper.
const digestOf = (link: string, pepper: SealedSecret): string => pepperDigest(pepper, "email_link", link);

export interface MailDb {
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

export async function enqueueMail(db: MailDb, input: MailInput, deps: MailDeps): Promise<string> {
  const mail = mailSchema.parse(input);
  const vars = TEMPLATES[mail.template].vars.parse(mail.vars);
  if (TEMPLATES[mail.template].sealedLink !== (mail.link !== undefined)) {
    throw new Error(`the ${mail.template} mail ${mail.link === undefined ? "needs" : "takes no"} link`);
  }
  const id = String((await db.query("SELECT uuidv7() AS id")).rows[0]?.id);
  const sealed =
    mail.link === undefined ? undefined : seal(mail.link, emailLinkAad(id, mail.workspaceId, 0), deps.keys);
  await db.query(
    `SELECT app.email_outbox_enqueue($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
    [
      id,
      mail.workspaceId,
      mail.recipient,
      mail.template,
      mail.locale,
      JSON.stringify(vars),
      sealed?.ciphertext ?? null,
      sealed?.iv ?? null,
      sealed?.tag ?? null,
      sealed?.wrapIv ?? null,
      sealed?.wrapTag ?? null,
      sealed?.wrappedDek ?? null,
      sealed?.keyId ?? null,
      sealed?.formatVersion ?? null,
      mail.link === undefined ? null : digestOf(mail.link, deps.pepper),
      mail.priority,
      mail.maxAttempts,
    ],
  );
  return id;
}
