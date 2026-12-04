import { createHash, randomBytes, randomUUID } from "node:crypto";
import { SealedSecret } from "@shoutory/core/crypto";
import { pepperDigest } from "@shoutory/core/crypto/digest";
import { ipSubject } from "../../src/auth/throttle.js";
import { type Fixture, PEPPER } from "../integration/auth/harness.js";
import { seedWorkspace, unique } from "./tenancy.js";

type Pool = ReturnType<Fixture["db"]["pool"]>;
type PoolClient = object;

export const PAGE = "/api/portal/page";
export const OPEN = "/api/portal/open";
export const NEW_LINK = "/api/portal/new-link";
export const SESSION = "/api/portal/session";
export const NONCE_COOKIE = "__Host-shoutory-portal-nonce";
export const DEVICE_COOKIE = "__Host-shoutory-portal";

// A token is 32 random bytes in base64url; the grant stores the SHA-256 of the decoded bytes.
export const newToken = (): string => randomBytes(32).toString("base64url");
export const digestOf = (token: string): Buffer =>
  createHash("sha256").update(Buffer.from(token, "base64url")).digest();

export type GrantState = "live" | "consumed" | "revoked" | "expired";

export interface PortalWorld {
  readonly ws: string;
  readonly contact: string;
  readonly email: string;
  readonly grant: string;
  readonly token: string;
  readonly device: string;
  readonly expiresInDays: number;
  readonly createdBy: string;
}

interface PlantOptions {
  readonly state?: GrantState;
  readonly locale?: string;
  readonly expiresInDays?: number;
  readonly workspace?: string;
  readonly contact?: { id: string; email: string };
}

// Plants a contact and one grant by plain SQL, so no feature code is involved. A consumed grant holds the digest of
// `device`, the cookie value of the browser that opened it.
export async function plantPortal(
  fx: Fixture,
  organization: string,
  createdBy: string,
  options: PlantOptions = {},
): Promise<PortalWorld> {
  const ws = options.workspace ?? (await seedWorkspace(fx, organization));
  const state = options.state ?? "live";
  const days = options.expiresInDays ?? 14;
  const token = newToken();
  const device = newToken();
  const email = options.contact?.email ?? `${unique("reviewer")}@example.test`;
  const [contact, grant] = await fx.admin(async (client) => {
    const contactId =
      options.contact?.id ??
      (
        await client.query(
          `INSERT INTO app.portal_contacts (workspace_id, email, display_name, locale)
           VALUES ($1, $2, 'portal-reviewer', $3) RETURNING id`,
          [ws, email, options.locale ?? "en"],
        )
      ).rows[0].id;
    const expires = state === "expired" ? "now() - interval '1 hour'" : `now() + interval '${days} days'`;
    const found = await client.query(
      `INSERT INTO app.portal_grants (workspace_id, portal_contact_id, scope, expires_at, revoked_at,
         device_cookie_hash, created_by, token_hash)
       VALUES ($1, $2, 'workspace_review_scope', ${expires}, ${state === "revoked" ? "now()" : "NULL"},
         $3, $4, $5) RETURNING id`,
      [ws, contactId, state === "consumed" ? digestOf(device) : null, createdBy, digestOf(token)],
    );
    if (state === "consumed") {
      await client.query("UPDATE app.portal_grants SET token_consumed_at = now() WHERE id = $1", [
        found.rows[0].id,
      ]);
    }
    return [contactId as string, found.rows[0].id as string];
  });
  return { ws, contact, email, grant, token, device, expiresInDays: days, createdBy };
}

export interface ParsedCookie {
  readonly name: string;
  readonly value: string;
  readonly attributes: Readonly<Record<string, string | true>>;
}

export function parseCookie(line: string): ParsedCookie {
  const [pair = "", ...rest] = line.split(";");
  const at = pair.indexOf("=");
  const attributes: Record<string, string | true> = {};
  for (const part of rest) {
    const [key = "", ...value] = part.trim().split("=");
    attributes[key.toLowerCase()] = value.length === 0 ? true : value.join("=");
  }
  return { name: pair.slice(0, at), value: pair.slice(at + 1), attributes };
}

export const cookiesOf = (response: Response): ParsedCookie[] =>
  response.headers.getSetCookie().map(parseCookie);
export const cookieNamed = (response: Response, name: string): ParsedCookie | undefined =>
  cookiesOf(response).find((cookie) => cookie.name === name);

export interface Page {
  readonly nonce: string;
  readonly cookie: string;
  readonly response: Response;
}

// What the shell does first: the page answer sets the nonce cookie and carries the same value for the body.
export async function loadPage(
  fx: Fixture,
  peer?: string,
  extra: Record<string, string> = {},
): Promise<Page> {
  const response = await fx.request(PAGE, { ...(peer ? { peer } : {}), headers: extra });
  const body = (await response.clone().json()) as { data?: { nonce?: string } };
  const nonce = body.data?.nonce ?? "";
  return { nonce, cookie: `${NONCE_COOKIE}=${cookieNamed(response, NONCE_COOKIE)?.value ?? ""}`, response };
}

export interface Opened {
  readonly response: Response;
  readonly body: { data?: { state?: string; expires_at?: string } };
}

export async function postOpen(
  fx: Fixture,
  token: string,
  options: {
    peer?: string;
    device?: string;
    remember?: boolean;
    nonce?: string | null;
    cookieNonce?: boolean;
  } = {},
): Promise<Opened> {
  const peer = options.peer;
  const page = await loadPage(fx, peer);
  const cookie = [
    options.cookieNonce === false ? "" : page.cookie,
    options.device === undefined ? "" : `${DEVICE_COOKIE}=${options.device}`,
  ]
    .filter(Boolean)
    .join("; ");
  const response = await fx.request(OPEN, {
    ...(peer ? { peer } : {}),
    headers: cookie ? { cookie } : {},
    body: {
      token,
      ...(options.nonce === null ? {} : { nonce: options.nonce ?? page.nonce }),
      remember: options.remember ?? false,
    },
  });
  return { response, body: (await response.clone().json()) as Opened["body"] };
}

export async function postNewLink(fx: Fixture, token: string, peer?: string) {
  const page = await loadPage(fx, peer);
  const response = await fx.request(NEW_LINK, {
    ...(peer ? { peer } : {}),
    headers: { cookie: page.cookie },
    body: { token, nonce: page.nonce },
  });
  return { response, body: (await response.clone().json()) as { data?: { state?: string } } };
}

export const probe = (fx: Fixture, device: string | undefined, extra: Record<string, string> = {}) =>
  fx.request(SESSION, {
    headers: { ...(device === undefined ? {} : { cookie: `${DEVICE_COOKIE}=${device}` }), ...extra },
  });

export const probeState = async (fx: Fixture, device: string | undefined): Promise<string | undefined> =>
  ((await (await probe(fx, device)).json()) as { data?: { state?: string } }).data?.state;

export const grantRow = (fx: Fixture, id: string) =>
  fx.admin(
    async (client) =>
      (
        await client.query(
          `SELECT token_consumed_at, device_cookie_hash, revoked_at, expires_at
           FROM app.portal_grants WHERE id = $1`,
          [id],
        )
      ).rows[0] as {
        token_consumed_at: Date | null;
        device_cookie_hash: Buffer | null;
        revoked_at: Date | null;
        expires_at: Date;
      },
  );

const pepper = new SealedSecret(PEPPER);

// The bucket key the throttle derives, so a test reads a bucket without going through the throttle.
export async function bucketTokens(fx: Fixture, scope: string, subject: string): Promise<number | undefined> {
  const key = pepperDigest(pepper, scope, subject);
  const found = await fx.admin((client) =>
    client.query("SELECT tokens FROM app.rate_buckets WHERE scope = $1 AND key = $2", [scope, key]),
  );
  return found.rows[0] === undefined ? undefined : Number(found.rows[0].tokens);
}

export const ipBucket = (fx: Fixture, peer: string) => bucketTokens(fx, "portal_ip", ipSubject(peer));
export const linkBucket = (fx: Fixture, token: string) => bucketTokens(fx, "portal_link", token);

export const outboxFor = (fx: Fixture, recipient: string) =>
  fx.admin(
    async (client) =>
      (
        await client.query(
          `SELECT template, locale, link_ciphertext IS NULL AS link_free, vars
           FROM app.email_outbox WHERE recipient = $1 ORDER BY created_at`,
          [recipient],
        )
      ).rows as { template: string; locale: string; link_free: boolean; vars: unknown }[],
  );

// Records the text of every statement sent through the pools while a request runs.
export function recordStatements(pools: Pool[]): { texts: string[]; stop(): void } {
  const texts: string[] = [];
  const restores: (() => void)[] = [];
  type Loose = (...args: unknown[]) => unknown;
  const textOf = (first: unknown) =>
    typeof first === "string" ? first : String((first as { text?: unknown } | undefined)?.text ?? "");
  const wrapped = new WeakSet<object>();
  for (const pool of pools) {
    const target = pool as unknown as { query: Loose; connect: Loose };
    const { query, connect } = target;
    target.query = (...args) => {
      texts.push(textOf(args[0]));
      return query.apply(pool, args);
    };
    target.connect = async (...args) => {
      // The pool's own `query` asks for a client with a callback, which answers nothing here.
      const client = (await connect.apply(pool, args)) as PoolClient | undefined;
      if (client && !wrapped.has(client)) {
        wrapped.add(client);
        const inner = (client as unknown as { query: Loose }).query;
        (client as unknown as { query: Loose }).query = (...queryArgs) => {
          texts.push(textOf(queryArgs[0]));
          return inner.apply(client, queryArgs);
        };
      }
      return client;
    };
    restores.push(() => {
      target.query = query;
      target.connect = connect;
    });
  }
  return {
    texts,
    stop: () => {
      for (const restore of restores) restore();
    },
  };
}

export const newId = (): string => randomUUID();
