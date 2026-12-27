import { type Aad, open, type SealedSecret, type StoredSecret } from "@shoutory/core/crypto";
import { defaultOriginPolicy, type OriginPolicy } from "@shoutory/core/http/origin-policy";
import type { KeyProvider } from "@shoutory/core/keys";
import type { StorageDriver } from "@shoutory/core/storage";
import { withTenant } from "@shoutory/db/context";
import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import { createTransport, type Transporter } from "nodemailer";
import type { Logger } from "../logging/logger.js";
import { emailLinkAad } from "../mail/enqueue.js";
import { LOGO_CID, mailHtml } from "../mail/html.js";
import { noticePage } from "../mail/notice-link.js";
import { type MailTemplate, mailLocale, TEMPLATES } from "../mail/templates.js";
import { unsubscribeToken } from "../mail/unsubscribe-token.js";
import { linkBaseOf } from "../security/origin-policy.js";
import { STOP_WAIT_MS } from "../shutdown.js";
import { intervalLoop } from "./outbox-relay.js";

export interface MailSenderOptions {
  readonly pool: AppPool;
  readonly keys: KeyProvider;
  readonly pepper: SealedSecret;
  // Both absent on an instance with no mail server, and then nothing is sent.
  readonly smtpUrl?: SealedSecret | undefined;
  readonly from?: string | undefined;
  // Marketing mail is refused without a sender different from `from`.
  readonly marketingFrom?: string | undefined;
  // A worker may lack it, and then marketing mail is refused.
  readonly publicOrigin?: string | undefined;
  // Builds the links of notice mails; without it they are built on `publicOrigin`, and with neither there is none.
  readonly originPolicy?: OriginPolicy | undefined;
  // Where a client mail's logo is read from; without it a client mail goes without its logo.
  readonly storage?: StorageDriver | undefined;
  readonly logger: Logger;
  readonly templates?: Readonly<Record<string, MailTemplate>>;
  readonly batch?: number;
  readonly intervalMs?: number;
  // A row is not started when its send could pass the lease.
  readonly sendTimeoutMs?: number;
  readonly stopTimeoutMs?: number;
  readonly now?: () => number;
}

export interface MailSender {
  tick(): Promise<number>;
  start(): void;
  stop(): Promise<void>;
}

interface Claimed {
  id: string;
  workspace_id: string | null;
  recipient: string;
  template: string;
  locale: string;
  vars: unknown;
  link_ciphertext: Buffer | null;
  link_iv: Buffer | null;
  link_auth_tag: Buffer | null;
  link_wrap_iv: Buffer | null;
  link_wrap_tag: Buffer | null;
  link_wrapped_dek: Buffer | null;
  link_key_id: string | null;
  link_format_version: number | null;
  link_generation: number | null;
  attempts: number;
}

const DEFAULT_BATCH = 10;
const DEFAULT_INTERVAL_MS = 1_000;
const DEFAULT_SEND_TIMEOUT_MS = 60_000;
const CONNECT_TIMEOUT_MS = 10_000;
const SOCKET_TIMEOUT_MS = 30_000;
// The lease `email_outbox_claim` gives a row: five minutes.
const LEASE_MS = 5 * 60_000;
const SAFE_CODE = /^[A-Z0-9_]{1,32}$/;

class SendTimeout extends Error {
  override readonly name = "SendTimeout";
}

function openLink(row: Claimed, keys: KeyProvider): string {
  const { link_ciphertext: ciphertext, link_iv: iv, link_auth_tag: tag, link_wrap_iv: wrapIv } = row;
  const { link_wrap_tag: wrapTag, link_wrapped_dek: wrappedDek } = row;
  const { link_key_id: keyId, link_format_version: formatVersion, link_generation: generation } = row;
  if (!ciphertext || !iv || !tag || !wrapIv || !wrapTag || !wrappedDek || !keyId) {
    throw new Error("the mail row holds no sealed link");
  }
  if (formatVersion === null || generation === null) throw new Error("the mail row holds no sealed link");
  const stored: StoredSecret = { formatVersion, keyId, iv, ciphertext, tag, wrapIv, wrapTag, wrappedDek };
  const aad: Aad = emailLinkAad(row.id, row.workspace_id, generation);
  return open(stored, aad, keys).expose();
}

function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new SendTimeout("the SMTP send ran past its timeout")), ms);
  });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

// `reason` is one of a fixed few, never text from a row.
class MarketingRefused extends Error {
  override readonly name = "MarketingRefused";
  constructor(readonly reason: "no_marketing_sender" | "same_sender" | "no_https_origin") {
    super("the marketing mail was refused before SMTP");
  }
}

const addressOf = (sender: string): string => (/<([^>]+)>/.exec(sender)?.[1] ?? sender).trim().toLowerCase();

interface Envelope {
  readonly from: string | { readonly name: string; readonly address: string };
  readonly headers?: Readonly<Record<string, string>>;
}

// Marketing mail needs its own sender and an https unsubscribe URL (both List-Unsubscribe headers, RFC 8058); any gap
// refuses it here, before an SMTP connection.
function envelopeOf(
  options: MailSenderOptions,
  from: string,
  template: MailTemplate,
  recipient: string,
): Envelope {
  const { marketingFrom, publicOrigin, pepper } = options;
  if (template.class === "transactional") return { from };
  if (!marketingFrom) throw new MarketingRefused("no_marketing_sender");
  if (addressOf(marketingFrom) === addressOf(from)) throw new MarketingRefused("same_sender");
  if (!publicOrigin?.startsWith("https://")) throw new MarketingRefused("no_https_origin");
  const url = `${publicOrigin}/api/v1/unsubscribe/${unsubscribeToken(pepper, recipient)}`;
  return {
    from: marketingFrom,
    headers: {
      "List-Unsubscribe": `<${url}>, <mailto:${addressOf(marketingFrom)}?subject=unsubscribe>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
  };
}

// Only the row id, the error class and a safe code: an SMTP answer may echo the message and its link.
function logFailure(logger: Logger, row: Claimed, error: unknown): void {
  if (error instanceof MarketingRefused) {
    logger.error({ id: row.id, reason: error.reason }, "marketing mail refused before SMTP");
    return;
  }
  const code = (error as { code?: unknown } | null)?.code;
  logger.error(
    {
      id: row.id,
      error: error instanceof Error ? error.name : "NonError",
      ...(typeof code === "string" && SAFE_CODE.test(code) ? { errorCode: code } : {}),
    },
    "mail send failed",
  );
}

interface MailServer {
  readonly from: string;
  transport(): Transporter;
  close(): void;
}

function mailServer({ smtpUrl, from }: MailSenderOptions): MailServer | undefined {
  if (smtpUrl === undefined || from === undefined) return undefined;
  let transport: Transporter | undefined;
  return {
    from,
    transport: () => {
      const url = smtpUrl.expose();
      // A plain smtp: URL must upgrade with STARTTLS; `?requireTLS=false` in the URL opts out (it wins over this).
      transport ??= createTransport({
        url,
        requireTLS: new URL(url).protocol === "smtp:",
        connectionTimeout: CONNECT_TIMEOUT_MS,
        greetingTimeout: CONNECT_TIMEOUT_MS,
        socketTimeout: SOCKET_TIMEOUT_MS,
      });
      return transport;
    },
    close: () => transport?.close(),
  };
}

interface Sending {
  readonly options: MailSenderOptions;
  readonly templates: Readonly<Record<string, MailTemplate>>;
  readonly sendTimeoutMs: number;
  readonly server: MailServer | undefined;
}

interface Brand {
  readonly sender_address: string | null;
  readonly sender_name: string | null;
  readonly product_name: string | null;
  readonly accent: string | null;
  readonly logo_key: string | null;
  readonly logo_mime: string | null;
  readonly logo_size: string | null;
}

// The branding of the organization behind a client mail, read for this mail alone so a change shows at once; the sender
// is in it only while it is verified.
async function brandOf(ctx: Sending, row: Claimed, template: MailTemplate): Promise<Brand | undefined> {
  if (!template.branded || row.workspace_id === null) return undefined;
  const found = await withSystem(ctx.options.pool, "mail_sender", (tx) =>
    tx.query<Brand>("SELECT * FROM app.mail_branding($1)", [row.workspace_id]),
  );
  return found.rows[0];
}

const LOGO_MAX_BYTES = 256 * 1024;

// The stored logo, which the database only names when it is a ready image within the limits. An object that is gone
// leaves the mail without its logo and says so in the log; any other failure fails the send, which the queue retries.
async function logoOf(
  ctx: Sending,
  row: Claimed,
  brand: Brand,
): Promise<{ bytes: Buffer; mime: string } | undefined> {
  const { storage, logger } = ctx.options;
  const size = Number(brand.logo_size);
  if (storage === undefined || brand.logo_key === null || !(size > 0 && size <= LOGO_MAX_BYTES))
    return undefined;
  const body = await storage.get(brand.logo_key, { start: 0, end: size - 1 });
  if (body === null) {
    logger.warn({ id: row.id }, "the logo of a client mail is missing from storage");
    return undefined;
  }
  return { bytes: Buffer.from(await new Response(body).arrayBuffer()), mime: brand.logo_mime ?? "image/png" };
}

// The same code also covers a refused recipient, so a refusal of the sender is the one at the MAIL FROM step with a
// reply that says the sender is not allowed (550, 553, 554); a temporary reply, any other permanent reply and every
// other failure keep the ordinary retry of the queue.
const SENDER_REFUSALS: readonly unknown[] = [550, 553, 554];
function refusedSender(error: unknown): boolean {
  const { code, command, responseCode } = (error ?? {}) as Record<string, unknown>;
  return code === "EENVELOPE" && command === "MAIL FROM" && SENDER_REFUSALS.includes(responseCode);
}

// The workspace's name as it is at the send, under the same row rules as any read of it.
async function workspaceOf(ctx: Sending, ws: string) {
  const who = { principalKind: "job", jobPurpose: "mail_sender", workspaceIds: [ws] } as const;
  const found = await withTenant(ctx.options.pool, who, (tx) =>
    tx.query<{ name: string; organization_id: string }>(
      "SELECT name, organization_id FROM app.workspaces WHERE id = $1",
      [ws],
    ),
  );
  return found.rows[0];
}

function noticeLink(options: MailSenderOptions, row: Claimed, organizationId: string): string {
  const { originPolicy, publicOrigin } = options;
  const policy = originPolicy ?? (publicOrigin === undefined ? undefined : defaultOriginPolicy(publicOrigin));
  const page = noticePage(row.template, row.vars);
  if (policy === undefined || page === undefined) return "";
  return `${linkBaseOf(policy, "app", organizationId)}/w/${row.workspace_id}/${page}`;
}

// What the copy is rendered with: the sealed link, or a notice's own, and the workspace's name where the mail has it.
async function filling(ctx: Sending, row: Claimed, template: MailTemplate) {
  const sealed = template.sealedLink ? openLink(row, ctx.options.keys) : "";
  const { workspaceVar } = template;
  if (workspaceVar === undefined || row.workspace_id === null) return { link: sealed, vars: row.vars };
  const workspace = await workspaceOf(ctx, row.workspace_id);
  if (workspace === undefined) return { link: sealed, vars: row.vars };
  const vars = { ...(row.vars as object), [workspaceVar]: workspace.name };
  const link = template.sealedLink ? sealed : noticeLink(ctx.options, row, workspace.organization_id);
  return { link, vars };
}

async function send(ctx: Sending, server: MailServer, row: Claimed): Promise<void> {
  const found = ctx.templates[row.template];
  if (!found) throw new Error("the mail template is not registered");
  // The guard runs before the link is opened: a refused mail never touches the sealed link or the network.
  const envelope = envelopeOf(ctx.options, server.from, found, row.recipient);
  const { link, vars } = await filling(ctx, row, found);
  const locale = mailLocale(row.locale);
  const { subject, text } = found.render(locale, link, vars);
  const brand = await brandOf(ctx, row, found);
  const logo = brand === undefined ? undefined : await logoOf(ctx, row, brand);
  const look = brand && { accent: brand.accent, name: brand.product_name, logo: logo !== undefined };
  const html = mailHtml(row.template, locale, subject, text, link, look);
  const attachments = logo
    ? [{ filename: "logo", content: logo.bytes, contentType: logo.mime, cid: LOGO_CID }]
    : undefined;
  const message = {
    to: row.recipient,
    subject,
    text,
    ...(html === undefined ? {} : { html }),
    ...(attachments === undefined ? {} : { attachments }),
  };
  const started = Date.now();
  const transmit = (from: Envelope["from"], budgetMs: number) =>
    within(server.transport().sendMail({ ...envelope, from, ...message }), budgetMs);
  const { sender_address: address, sender_name: name } = brand ?? { sender_address: null, sender_name: null };
  if (address === null) return void (await transmit(envelope.from, ctx.sendTimeoutMs));
  try {
    await transmit(name === null ? address : { name, address }, ctx.sendTimeoutMs);
  } catch (error) {
    // The relay will not carry the branded sender: this mail goes once more with the default one inside the time the
    // first attempt left. The sender stops being verified only once that send succeeds, so a relay that is down for
    // everyone never unverifies an organization.
    const left = ctx.sendTimeoutMs - (Date.now() - started);
    if (!refusedSender(error) || left <= 0) throw error;
    await transmit(envelope.from, left);
    await withSystem(ctx.options.pool, "mail_sender", (tx) =>
      tx.query("SELECT app.mail_sender_refused($1)", [row.workspace_id]),
    );
  }
}

// With no mail server the row is tried as often as any other, so mail set up meanwhile sends it; the log says why once.
async function attempt(ctx: Sending, row: Claimed): Promise<boolean> {
  const { logger } = ctx.options;
  if (ctx.server === undefined) {
    if (row.attempts === 1) logger.warn({ event: "mail_not_set", id: row.id }, "no mail server is set");
    return false;
  }
  try {
    await send(ctx, ctx.server, row);
    return true;
  } catch (error) {
    logFailure(logger, row, error);
    return false;
  }
}

// The link is opened only inside send, once per attempt, and the mark erases it.
async function deliver(ctx: Sending, row: Claimed): Promise<boolean> {
  const { pool, logger } = ctx.options;
  const ok = await attempt(ctx, row);
  const marked = await withSystem(pool, "mail_sender", (tx) =>
    tx.query<{ ok: boolean }>("SELECT app.email_outbox_mark($1, $2, $3) AS ok", [row.id, row.attempts, ok]),
  );
  if (!marked.rows[0]?.ok) logger.warn({ id: row.id }, "mail claim was lost before the mark");
  return ok && marked.rows[0]?.ok === true;
}

// The SMTP send runs after the claim transaction ended (no external call inside a transaction). Rows are sent one by
// one, so a later row could outlive the lease: the batch stops before a row whose send could pass it, and the rows
// return when the lease lapses.
export function createMailSender(options: MailSenderOptions): MailSender {
  const { pool, logger, batch = DEFAULT_BATCH, now = Date.now } = options;
  const { sendTimeoutMs = DEFAULT_SEND_TIMEOUT_MS } = options;
  const templates = options.templates ?? TEMPLATES;
  const ctx: Sending = { options, templates, sendTimeoutMs, server: mailServer(options) };
  let stopped = false;

  async function tick(): Promise<number> {
    const claimed = await withSystem(pool, "mail_sender", (tx) =>
      tx.query<Claimed>("SELECT * FROM app.email_outbox_claim($1)", [batch]),
    );
    const claimedAt = now();
    let sent = 0;
    for (const row of claimed.rows) {
      // After a stop no further row starts.
      if (stopped) break;
      if (now() - claimedAt + sendTimeoutMs > LEASE_MS) {
        logger.warn({ id: row.id }, "mail batch stopped before the claim lease could lapse");
        break;
      }
      if (await deliver(ctx, row)) sent += 1;
    }
    return sent;
  }

  const { intervalMs = DEFAULT_INTERVAL_MS, stopTimeoutMs = STOP_WAIT_MS } = options;
  const loop = intervalLoop("mail sender", tick, logger, intervalMs, stopTimeoutMs);
  return {
    tick,
    start: loop.start,
    async stop() {
      stopped = true;
      await loop.stop();
      ctx.server?.close();
    },
  };
}
