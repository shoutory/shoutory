import { randomUUID } from "node:crypto";
import { CliError, EXIT } from "../errors.js";
import { failureOf, jsonOf, neverSent, REQUEST_TIMEOUT_MS, send } from "../http.js";
import { CLIENT_ID, resourceOf, tokenAnswer } from "./device.js";
import { type Held, withFileLock } from "./lock.js";
import {
  type Credential,
  credentialPath,
  type Host,
  readCredential,
  removeCredential,
  saveCredential,
} from "./store.js";

// Longer than the one request a holder waits for, so a live holder is never overtaken.
const STALE_AFTER_MS = REQUEST_TIMEOUT_MS + 15_000;
// A token about to run out would run out on the way.
const EARLY_MS = 30_000;

export interface Session extends Host {
  readonly transport: typeof fetch;
  readonly now: () => number;
  readonly sleep: (milliseconds: number) => Promise<void>;
}

type OAuth = Extract<Credential, { kind: "oauth" }>;

// How often a run starts again when another changed the sign-in under it.
const TRIES = 3;

/** Runs the work while no other process may spend the stored refresh token. */
export function withRefreshLock<T>(session: Session, work: (held: Held) => Promise<T>): Promise<T> {
  return withFileLock(`${credentialPath(session)}.lock`, session, STALE_AFTER_MS, work);
}

/** One run's hold on the stored sign-in. */
export interface Holding {
  readonly session: Session;
  readonly held: Held;
  /** Names this run in the marker it writes. */
  readonly claim: string;
}

/**
 * Runs an attempt under the lock, again from the stored sign-in when the attempt found it changed or the lock lost and
 * answered nothing. Such an attempt has sent nothing, or has left what was stored meanwhile alone.
 */
export async function fromTheStore<T>(
  session: Session,
  attempt: (holding: Holding) => Promise<T | undefined>,
): Promise<T> {
  const claim = randomUUID();
  for (let tries = 0; tries < TRIES; tries += 1) {
    const done = await withRefreshLock(session, (held) => attempt({ session, held, claim }));
    if (done !== undefined) return done;
  }
  throw new CliError(EXIT.other, "another command keeps changing the sign-in; try again");
}

/** Whether the stored sign-in is exactly this one. */
export const stillIs = async (session: Session, expected: Credential): Promise<boolean> =>
  JSON.stringify(await readCredential(session)) === JSON.stringify(expected);

/** Not marked as sent by any run but this one. */
export const unsent = (stored: OAuth, claim: string): boolean =>
  stored.spent !== true || stored.spentBy === claim;

/**
 * Marks the stored refresh token as spent before it is sent, so a process killed from here on leaves a token no later
 * command sends. Answers the marked sign-in only when the token may be sent now.
 */
export async function claimToken(holding: Holding, stored: OAuth): Promise<OAuth | undefined> {
  const { session, held, claim } = holding;
  const marked: OAuth = { ...stored, spent: true, spentBy: claim };
  const unchanged = async (expected: OAuth) => (await held()) && (await stillIs(session, expected));
  if (!(await saveCredential(session, marked, () => unchanged(stored)))) return undefined;
  return (await unchanged(marked)) ? marked : undefined;
}

const signInAgain = (details: readonly string[] = []) =>
  new CliError(
    EXIT.signedOut,
    "the sign-in could not be renewed; sign in again with shoutory-cli login",
    details,
  );

const usable = (session: Session, stored: OAuth) =>
  stored.spent !== true && session.now() < stored.expiresAt - EARLY_MS;

async function stillStored(session: Session): Promise<Credential> {
  const stored = await readCredential(session);
  if (stored !== undefined) return stored;
  throw new CliError(EXIT.signedOut, "not signed in; run shoutory-cli login --server <url>");
}

/**
 * A sign-in that was marked and not used by the server, without the mark. Put back only where the mark still stands: a
 * newer sign-in or a sign-out made meanwhile is left as it is.
 */
async function giveBack(session: Session, marked: OAuth): Promise<void> {
  const { spent: _spent, spentBy: _spentBy, ...token } = marked;
  await saveCredential(session, token, () => stillIs(session, marked));
}

/** Sends the refresh token. It is given back for a later try only when the server cannot have used it. */
async function request(session: Session, marked: OAuth): Promise<Response> {
  const server = new URL(marked.server);
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: marked.refreshToken,
    client_id: CLIENT_ID,
    resource: resourceOf(server),
  });
  const api = { server, transport: session.transport };
  try {
    return await send(api, { method: "POST", path: "/api/auth/oauth2/token", body });
  } catch (error) {
    if (!neverSent(error)) throw signInAgain();
    await giveBack(session, marked);
    throw new CliError(EXIT.other, "the server could not be reached");
  }
}

async function refused(session: Session, marked: OAuth, response: Response): Promise<CliError> {
  if (response.status === 429) {
    await giveBack(session, marked);
    return new CliError(EXIT.rateLimited, "the server asks to wait before the sign-in is renewed");
  }
  const body = await jsonOf(response);
  const spentForGood = (body as { error?: unknown } | undefined)?.error === "invalid_grant";
  const invalid = (response.status === 400 || response.status === 401) && spentForGood;
  if (invalid && (await stillIs(session, marked))) await removeCredential(session);
  return signInAgain(failureOf(response.status, body, [marked.refreshToken]).details);
}

/** A token to send, with the server it was issued by: both from one read of the store. */
export interface SignIn {
  readonly server: string;
  readonly token: string;
}

/** Stores the answer before it is used; nothing when the stored sign-in is no longer the one that was sent. */
async function keepAnswer(session: Session, marked: OAuth, response: Response): Promise<SignIn | undefined> {
  const read = tokenAnswer.safeParse(await response.json().catch(() => undefined));
  if (!read.success) throw signInAgain();
  const renewed: OAuth = {
    kind: "oauth",
    server: marked.server,
    clientId: marked.clientId,
    accessToken: read.data.access_token,
    refreshToken: read.data.refresh_token,
    expiresAt: session.now() + read.data.expires_in * 1000,
  };
  const kept = await saveCredential(session, renewed, () => stillIs(session, marked));
  return kept ? { server: renewed.server, token: renewed.accessToken } : undefined;
}

/** The stored sign-in as it can be sent now, or nothing when it has to be renewed first. */
function sendable(session: Session, stored: Credential): SignIn | undefined {
  if (stored.kind === "key") return { server: stored.server, token: stored.key };
  return usable(session, stored) ? { server: stored.server, token: stored.accessToken } : undefined;
}

async function renew(holding: Holding): Promise<SignIn | undefined> {
  const { session, claim } = holding;
  const stored = await stillStored(session);
  const ready = sendable(session, stored);
  if (ready !== undefined || stored.kind === "key") return ready;
  if (!unsent(stored, claim)) throw signInAgain();
  const marked = await claimToken(holding, stored);
  if (marked === undefined) return undefined;
  const response = await request(session, marked);
  if (!response.ok) throw await refused(session, marked, response);
  return keepAnswer(session, marked, response);
}

/** The sign-in to send now, renewed first when the stored token has run out. */
export async function currentSignIn(session: Session): Promise<SignIn> {
  return sendable(session, await stillStored(session)) ?? fromTheStore(session, renew);
}
