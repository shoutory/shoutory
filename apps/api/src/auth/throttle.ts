import type { SealedSecret } from "@shoutory/core/crypto";
import { pepperDigest } from "@shoutory/core/crypto/digest";
import type { AppPool } from "@shoutory/db/pool";
import { Refusal } from "../errors/refusal.js";

type Scope =
  | "login_account"
  | "login_known"
  | "login_ip"
  | "verification_resend"
  | "signup_invited"
  | "link_confirm"
  | "two_factor"
  | "totp_code"
  | "password_reset"
  | "email_change"
  | "invite"
  | "invite_accept"
  | "invite_peek"
  | "invite_join"
  | "unsubscribe"
  | "connect_start"
  | "connect_callback"
  | "post_autosave"
  | "magic_link_send_email"
  | "magic_link_send_ip"
  | "magic_link_guess_ip"
  | "portal_ip"
  | "portal_link"
  | "portal_new_link"
  | "portal_lock_notice"
  | "portal_mail"
  | "portal_read"
  | "portal_decide"
  | "portal_comment"
  | "share_ip"
  | "share_link"
  | "share_comment"
  | "connect_link_ip"
  | "connect_link"
  | "connect_link_callback"
  | "sso_discover_ip"
  | "sso_start_ip"
  | "branding_check"
  | "api_key"
  | "api_user"
  | "ip"
  | "api_validate"
  | "cimd_fetch_ip"
  | "cimd_fetch_host"
  | "cimd_fetch_global"
  | "oauth_register_ip"
  | "oauth_register_global"
  | "webhook_test"
  | "webhook_workspace"
  | "oauth_token_ip"
  | "device_code_ip"
  | "device_guess_user"
  | "device_guess_ip"
  | "oauth_revoke_ip"
  | "oauth_refused_ip"
  | "oauth_refused_global"
  | "oauth_authorize_user"
  | "oauth_authorize_ip";

// A successful sign-in refunds the whole account bucket: `bucket_take` accepts a cost down to minus the capacity.
const LOGIN_ACCOUNT_CAPACITY = 100;
const LOGIN_KNOWN_CAPACITY = 10;

export const emailDigest = (pepper: SealedSecret, address: string): string =>
  pepperDigest(pepper, "email_suppression", address.toLowerCase());

const IPV6_GROUPS = 8;
const IPV6_PREFIX_GROUPS = 4;

// IPv6 is keyed on the /64 prefix: a host owns a whole /64, so the full address would be no limit at all.
export function ipSubject(address: string): string {
  if (!address.includes(":") || address.includes(".")) return address;
  const [head = "", tail] = address.split("::");
  const front = head === "" ? [] : head.split(":");
  const back = tail === undefined || tail === "" ? [] : tail.split(":");
  const gap = tail === undefined ? [] : Array<string>(IPV6_GROUPS - front.length - back.length).fill("0");
  const prefix = [...front, ...gap, ...back].slice(0, IPV6_PREFIX_GROUPS);
  return `${prefix.map((group) => group.toLowerCase().padStart(4, "0")).join(":")}::/64`;
}

interface Taken {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly retry_after_seconds: number;
}

export interface Throttle {
  /** Takes one token and answers what is left, or refuses with the time to wait. */
  spend(scope: Scope, subject: string): Promise<Taken>;
  spendIp(scope: Scope, address: string): Promise<Taken>;
  /** Gives one token back, for a request that turned out to be no failure. */
  refund(scope: Scope, subject: string): Promise<void>;
  refundIp(scope: Scope, address: string): Promise<void>;
  /** Takes one token if there is one and says so, without refusing. */
  tryTake(scope: Scope, subject: string): Promise<boolean>;
  tryAccount(email: string): Promise<boolean>;
  refundAccount(subject: string): Promise<void>;
  /** Gives a known browser's own bucket all of it back; its subject is the cookie's nonce. */
  refundKnown(nonce: string): Promise<void>;
}

export function createThrottle(pool: AppPool, pepper: SealedSecret): Throttle {
  const take = async (scope: Scope, subject: string, cost: number): Promise<Taken> => {
    const key = pepperDigest(pepper, scope, subject);
    const answer = await pool.query("SELECT * FROM app.bucket_take($1, $2, $3)", [key, scope, cost]);
    return answer.rows[0] as Taken;
  };
  const spend = async (scope: Scope, subject: string): Promise<Taken> => {
    const taken = await take(scope, subject, 1);
    if (!taken.allowed) {
      throw new Refusal("too_many_requests", `bucket ${scope} is empty`, {
        retryAfterSeconds: taken.retry_after_seconds,
      });
    }
    return taken;
  };
  const refund = async (scope: Scope, subject: string): Promise<void> => {
    await take(scope, subject, -1);
  };
  return {
    spend,
    spendIp: (scope, address) => spend(scope, ipSubject(address)),
    refund,
    refundIp: (scope, address) => refund(scope, ipSubject(address)),
    async tryTake(scope, subject) {
      return (await take(scope, subject, 1)).allowed;
    },
    async tryAccount(email) {
      return (await take("login_account", email.toLowerCase(), 1)).allowed;
    },
    async refundAccount(subject) {
      await take("login_account", subject.toLowerCase(), -LOGIN_ACCOUNT_CAPACITY);
    },
    async refundKnown(nonce) {
      await take("login_known", nonce, -LOGIN_KNOWN_CAPACITY);
    },
  };
}
