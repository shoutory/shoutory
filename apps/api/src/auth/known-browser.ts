import { randomBytes, timingSafeEqual } from "node:crypto";
import type { SealedSecret } from "@shoutory/core/crypto";
import { pepperDigest } from "@shoutory/core/crypto/digest";
import type { AppPool } from "@shoutory/db/pool";
import { cookieValue } from "./cookie.js";

const KNOWN_BROWSER_COOKIE = "__Host-shoutory_known";
// The longest a browser keeps any cookie.
const KNOWN_SECONDS = 400 * 24 * 60 * 60;
const NONCE_BYTES = 18;

export interface KnownAccount {
  readonly userId: string;
  /** Raised when the account's earlier browsers are to be forgotten. */
  readonly epoch: number;
}

const macOf = (pepper: SealedSecret, userId: string, nonce: string, epoch: string): string =>
  pepperDigest(pepper, "known_browser", `${userId}.${nonce}.${epoch}`);

export function knownBrowserCookie(pepper: SealedSecret, account: KnownAccount, nonce: string): string {
  const { userId, epoch } = account;
  const value = `${userId}.${nonce}.${epoch}.${macOf(pepper, userId, nonce, String(epoch))}`;
  return `${KNOWN_BROWSER_COOKIE}=${value}; Max-Age=${KNOWN_SECONDS}; Path=/; HttpOnly; Secure; SameSite=Lax`;
}

/** The nonce of a cookie made for this account at its present epoch; any other value gives nothing. */
export function knownNonce(
  pepper: SealedSecret,
  value: string | undefined,
  account: KnownAccount,
): string | undefined {
  const [userId = "", nonce = "", epoch = "", mac = "", ...more] = (value ?? "").split(".");
  const expected = Buffer.from(macOf(pepper, userId, nonce, epoch));
  const given = Buffer.from(mac);
  const signed = given.length === expected.length && timingSafeEqual(given, expected);
  const current = userId === account.userId && epoch === String(account.epoch);
  return signed && current && more.length === 0 ? nonce : undefined;
}

export interface KnownBrowsers {
  /** The nonce of the request's cookie, when it was made for the account at this address. */
  recognise(email: string, headers: Headers): Promise<string | undefined>;
  /** The Set-Cookie line that makes this browser known to the account. */
  remember(userId: string): Promise<string>;
  /**
   * Every other browser known so far counts as new from now on. The one asking, if it was known, stays known under
   * the same nonce, so its count of tries goes on; it answers that browser's Set-Cookie line.
   */
  forgetOthers(userId: string, headers: Headers): Promise<string | undefined>;
}

interface AccountRow {
  readonly id: string;
  readonly epoch: number;
}

const SELECT = 'SELECT id, known_browser_epoch AS epoch FROM auth."user" WHERE';

export function createKnownBrowsers(pool: AppPool, pepper: SealedSecret): KnownBrowsers {
  const account = async (where: "id" | "email", value: string): Promise<AccountRow | undefined> =>
    (await pool.query<AccountRow>(`${SELECT} ${where} = $1`, [value])).rows[0];
  return {
    async recognise(email, headers) {
      // Asked with or without a cookie, so both kinds of attempt do the same work.
      const found = await account("email", email.toLowerCase());
      if (!found) return undefined;
      const presented = cookieValue(headers, KNOWN_BROWSER_COOKIE);
      return knownNonce(pepper, presented, { userId: found.id, epoch: found.epoch });
    },
    async remember(userId) {
      const found = await account("id", userId);
      if (!found) throw new Error("a signed-in account has no row");
      const nonce = randomBytes(NONCE_BYTES).toString("base64url");
      return knownBrowserCookie(pepper, { userId: found.id, epoch: found.epoch }, nonce);
    },
    async forgetOthers(userId, headers) {
      const found = await account("id", userId);
      if (!found) throw new Error("a signed-in account has no row");
      const nonce = knownNonce(pepper, cookieValue(headers, KNOWN_BROWSER_COOKIE), {
        userId,
        epoch: found.epoch,
      });
      await pool.query('UPDATE auth."user" SET known_browser_epoch = known_browser_epoch + 1 WHERE id = $1', [
        userId,
      ]);
      if (nonce === undefined) return undefined;
      const epoch = (await account("id", userId))?.epoch ?? found.epoch + 1;
      return knownBrowserCookie(pepper, { userId, epoch }, nonce);
    },
  };
}
