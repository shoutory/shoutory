import { CLIENT_ID, discover, pollToken, requestCode, revoke } from "../auth/device.js";
import { environmentOf, KEY_VARIABLE } from "../auth/environment.js";
import { claimToken, fromTheStore, type Holding, stillIs, unsent } from "../auth/refresh.js";
import {
  type Credential,
  credentialPath,
  lockDownStore,
  readCredential,
  removeCredential,
  removeLeftovers,
  saveCredential,
} from "../auth/store.js";
import { type Answer, type Command, type Context, type Input, textFlag } from "../command.js";
import { CliError, EXIT } from "../errors.js";
import { type Api, parseServerUrl } from "../http.js";
import { openBrowser } from "../programs.js";
import { principalLines, readPrincipal, signedInApi } from "./signed-in.js";

const SCOPES = [
  "offline_access",
  "posts:read",
  "posts:create",
  "posts:schedule",
  "drafts:create",
  "channels:read",
  "media:read",
];

async function browse(context: Context, address: string): Promise<void> {
  try {
    await openBrowser(context, address);
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    context.say("The browser could not be opened; open the address yourself.");
  }
}

async function withCode(context: Context, api: Api, allowDelete: boolean): Promise<Credential> {
  await discover(api);
  const code = await requestCode(api, allowDelete ? [...SCOPES, "posts:delete"] : SCOPES);
  // The server sends the code without the hyphen that its page shows.
  context.say(`Your code: ${code.user_code.replace(/^([A-Z0-9]{4})([A-Z0-9]{4})$/, "$1-$2")}`);
  context.say(`Type it at: ${code.verification_uri}`);
  await browse(context, code.verification_uri);
  context.say("Waiting for your approval...");
  const tokens = await pollToken(api, code, context);
  return {
    kind: "oauth",
    server: api.server.origin,
    clientId: CLIENT_ID,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresAt: context.now() + tokens.expires_in * 1000,
  };
}

/** The sign-in that is about to be replaced; one that cannot be read cannot be revoked. */
const earlier = (context: Context) =>
  readCredential(context).catch((error: unknown) => {
    if (error instanceof CliError && error.exit === EXIT.signedOut) return undefined;
    throw error;
  });

/** Saves the new sign-in, then ends the one it replaced, whose token no command can reach any more. */
async function replace(
  { session, held }: Holding,
  context: Context,
  credential: Credential,
  saved: () => void,
) {
  await removeLeftovers(session);
  const old = await earlier(context);
  const unchanged = async () => (await held()) && (old === undefined || (await stillIs(session, old)));
  if (!(await saveCredential(session, credential, unchanged))) return undefined;
  saved();
  if (old?.kind === "oauth" && old.spent !== true) {
    await revoke({ server: new URL(old.server), transport: session.transport }, old.refreshToken);
  }
  return true;
}

/** A sign-in that cannot be kept safely is given up on the server too. One already stored stays live. */
async function keep(context: Context, api: Api, credential: Credential): Promise<void> {
  let stored = false;
  const saved = () => {
    stored = true;
  };
  try {
    await lockDownStore(context);
    await fromTheStore(context, (holding) => replace(holding, context, credential, saved));
  } catch (error) {
    if (!stored && credential.kind === "oauth") await revoke(api, credential.refreshToken);
    throw error;
  }
}

/** A key comes on standard input only, and is kept only when the server takes it. */
async function withKey(context: Context, api: Api): Promise<Credential> {
  if (context.stdinIsTerminal) {
    const piped = `printf '%s' "$SHOUTORY_KEY" | shoutory-cli login --server ${api.server.origin} --key`;
    throw new CliError(EXIT.usage, "a key typed here would show on the screen; pipe it in", [piped]);
  }
  const key = (await context.stdin()).trim();
  if (!/^shy_\S+$/.test(key)) {
    const meant = "standard input holds something that is not an API key";
    throw new CliError(EXIT.usage, `${meant}; give the key, for example from a secret store`);
  }
  await readPrincipal({ ...api, token: key });
  return { kind: "key", server: api.server.origin, key };
}

async function runLogin(input: Input, context: Context) {
  const address = textFlag(input, "server");
  if (address === undefined) throw new CliError(EXIT.usage, "login needs --server <url>");
  const api = { server: parseServerUrl(address), transport: context.transport };
  const byKey = input.flags.key === true;
  if (byKey && input.flags["allow-delete"] === true) {
    throw new CliError(EXIT.usage, "a key has the scopes it was made with; --allow-delete does not apply");
  }
  const credential = byKey
    ? await withKey(context, api)
    : await withCode(context, api, input.flags["allow-delete"] === true);
  await keep(context, api, credential);
  const token = credential.kind === "oauth" ? credential.accessToken : credential.key;
  const reached = await readPrincipal({ ...api, token });
  const file = credentialPath(context);
  return {
    json: { server: api.server.origin, ...reached, credentialFile: file },
    lines: [...principalLines(reached), `The sign-in is stored in ${file}`],
  };
}

export const login: Command = {
  name: "login",
  usage: "login --server <url> [--key] [--allow-delete]",
  options: { server: { type: "string" }, key: { type: "boolean" }, "allow-delete": { type: "boolean" } },
  args: [],
  routes: [],
  run: runLogin,
};

const LISTED = "The access is still listed under Account > Connected apps; remove it there.";

const answer = (revoked: boolean, ...lines: string[]): Answer => ({ json: { revoked }, lines });

const signedOut = (revoked: boolean, said: readonly string[] = []) =>
  answer(revoked, revoked ? "Signed out." : `Signed out on this computer. ${LISTED}`, ...said);

// The token is sent at most once, ever: a second revoke would end every command line sign-in of the person.
async function signOut(holding: Holding): Promise<Answer | undefined> {
  const { session, held, claim } = holding;
  const stored = await readCredential(session);
  if (stored === undefined) return answer(false, "You are not signed in.");
  if (stored.kind === "oauth" && unsent(stored, claim)) {
    const marked = await claimToken(holding, stored);
    if (marked === undefined) return undefined;
    const server = new URL(marked.server);
    const said = await revoke({ server, transport: session.transport }, marked.refreshToken);
    const revoked = said === undefined;
    if (await stillIs(session, marked)) await removeCredential(session);
    else if ((await readCredential(session)) !== undefined) {
      return answer(revoked, "The old sign-in is ended. A newer one was made meanwhile and is kept.");
    }
    return signedOut(revoked, said);
  }
  if (!(await held())) return undefined;
  await removeCredential(session);
  if (stored.kind === "oauth") return signedOut(false);
  return answer(false, "The key is removed from this computer. It stays live until you revoke it.");
}

/** A file that cannot be read, locked or written: nothing was marked, so nothing may be sent. */
const storeFailed = (error: unknown): boolean =>
  error instanceof CliError
    ? error.exit === EXIT.signedOut
    : typeof (error as NodeJS.ErrnoException).code === "string";

/** Removes a sign-in that could not be revoked because its file does not work. */
async function forget(context: Context): Promise<Answer> {
  await removeCredential(context).catch((error: unknown) => {
    if (!storeFailed(error)) throw error;
    const file = credentialPath(context);
    throw new CliError(EXIT.other, `${file} could not be removed; delete it yourself. ${LISTED}`);
  });
  return answer(false, `Removed the stored sign-in, which could not be read or updated. ${LISTED}`);
}

async function endStored(context: Context): Promise<Answer> {
  try {
    return await fromTheStore(context, async (holding) => {
      await removeLeftovers(context);
      return signOut(holding);
    });
  } catch (error) {
    if (!storeFailed(error)) throw error;
    return forget(context);
  }
}

async function runLogout(_input: Input, context: Context): Promise<Answer> {
  const ended = await endStored(context);
  // Not read through environmentOf: a value it refuses must not fail a sign-out that has already happened.
  if (!context.env[KEY_VARIABLE]?.trim()) return ended;
  return {
    json: { ...(ended.json as object), environmentKey: true },
    lines: [...ended.lines, `${KEY_VARIABLE} is still set, and commands go on using it.`],
  };
}

export const logout: Command = {
  name: "logout",
  usage: "logout",
  options: {},
  args: [],
  routes: [],
  run: runLogout,
};

async function runWhoami(_input: Input, context: Context) {
  const api = await signedInApi(context);
  const reached = await readPrincipal(api);
  const named = environmentOf(context.env).key !== undefined;
  const file = named ? null : credentialPath(context);
  const source = named ? `The key comes from ${KEY_VARIABLE}.` : `The sign-in is stored in ${file}`;
  return {
    json: { server: api.server.origin, ...reached, credentialFile: file },
    lines: [`Server: ${api.server.origin}`, ...principalLines(reached), source],
  };
}

export const whoami: Command = {
  name: "whoami",
  usage: "whoami",
  options: {},
  args: [],
  routes: ["GET /api/v1/me"],
  run: runWhoami,
};
