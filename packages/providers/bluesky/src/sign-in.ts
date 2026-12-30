import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname } from "node:path";
import { SealedSecret } from "@shoutory/core/crypto";
import type { AdapterContext } from "@shoutory/provider-sdk/adapter";
import { listenLoopback } from "@shoutory/provider-sdk/loopback";
import type { ProviderResult } from "@shoutory/provider-sdk/result";
import { z } from "zod";
import { authorize, exchangeCode } from "./adapter.js";
import { textToJson } from "./http.js";
import { SCOPE } from "./oauth.js";

// The sign-in a person runs on their own machine to make the credentials file of a live run. It goes through the
// adapter's own connect steps, as the client the specification keeps for that: https://atproto.com/specs/oauth,
// "Localhost Client Development" (read 2026-12-29). Its id declares the callback path (the port is not compared) and
// the scopes, and it is a public client.
const CALLBACK = "/callback";
const CLIENT_ID = `http://localhost?${new URLSearchParams({ redirect_uri: `http://127.0.0.1${CALLBACK}`, scope: SCOPE })}`;
const WAIT_MS = 5 * 60_000;

const credentialsFile = z.strictObject({
  accessToken: z.string(),
  dpopKey: z.string(),
  did: z.string().startsWith("did:"),
  pdsHost: z.string(),
});

/** A failure whose message is safe to show: it quotes no token, code, key or answer body. */
export class SignInError extends Error {
  override readonly name = "SignInError";
}

// Any other error's message was not written here and may quote what the server sent.
export const failureText = (error: unknown): string =>
  error instanceof SignInError ? error.message : "the sign-in failed; nothing about the failure is shown";

export interface SignInInput {
  readonly handle: string;
  readonly credentialsPath: string;
  readonly say: (line: string) => void;
  readonly timeoutMs?: number;
}

// Only a file this wrote is written over, so a mistyped path cannot destroy another one.
function checkTarget(path: string): void {
  if (!existsSync(dirname(path))) throw new SignInError("the folder of the credentials file does not exist");
  if (!existsSync(path)) return;
  if (!credentialsFile.safeParse(textToJson(readFileSync(path, "utf8"))).success)
    throw new SignInError(
      "the file that exists there is not a Bluesky credentials file; it was left as it is",
    );
}

const sameText = (left: string, right: string): boolean => {
  const [a, b] = [Buffer.from(left), Buffer.from(right)];
  return a.length === b.length && timingSafeEqual(a, b);
};

function stop(server: Server): void {
  server.close();
  server.closeAllConnections();
}

/**
 * Takes the first callback that carries this sign-in's state, then stops listening. Anything else is answered 404 and
 * the wait goes on, so another program on the machine cannot end it.
 */
export function callbackOf(server: Server, state: string, timeoutMs: number): Promise<URLSearchParams> {
  return new Promise((resolve, reject) => {
    let taken = false;
    const timer = setTimeout(() => {
      stop(server);
      reject(new SignInError("no answer came back from the browser in time; run the sign-in again"));
    }, timeoutMs);
    server.once("close", () => clearTimeout(timer));
    server.on("request", (request, response) => {
      const [path, ...query] = (request.url ?? "").split("?");
      const answer = new URLSearchParams(query.join("?"));
      if (taken || path !== CALLBACK || !sameText(answer.get("state") ?? "", state)) {
        response.writeHead(404, { connection: "close" }).end();
        return;
      }
      taken = true;
      clearTimeout(timer);
      // `close` also comes when the browser leaves before the reply is finished.
      response.once("close", () => {
        stop(server);
        resolve(answer);
      });
      response.writeHead(200, {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
        connection: "close",
      });
      response.end("You can close this page.\n");
    });
  });
}

// An error code is a short documented word (RFC 6749 section 4.1.2.1); anything else is not repeated.
const wordOf = (value: string | undefined) =>
  value !== undefined && /^[A-Za-z_]{1,64}$/.test(value) ? value : "unknown error";

const refusal = (step: string, result: ProviderResult) =>
  new SignInError(
    `the sign-in could not ${step}: ${wordOf(result.ok ? undefined : (result.providerCode ?? result.errorClass))}`,
  );

function codeOf(answer: URLSearchParams, issuer: string | undefined): string {
  const bad = (why: string) => new SignInError(`the sign-in was not completed: ${why}`);
  if (answer.get("iss") !== issuer) throw bad("the answer is from another server");
  const error = answer.get("error");
  if (error !== null) throw bad(`the server answered ${wordOf(error)}`);
  const code = answer.get("code");
  if (!code) throw bad("the answer holds no code");
  return code;
}

async function grant(context: AdapterContext, input: SignInInput, server: Server) {
  const redirectUri = `http://127.0.0.1:${await listenLoopback(server)}${CALLBACK}`;
  const app = { clientId: CLIENT_ID, clientSecret: new SealedSecret("") };
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(verifier).digest("base64url");
  const started = await authorize(context, {
    app,
    state,
    codeChallenge,
    redirectUri,
    loginHint: input.handle,
  });
  if (!("url" in started)) throw refusal("start", started);
  const answered = callbackOf(server, state, input.timeoutMs ?? WAIT_MS);
  input.say("Open this address in your browser and sign in to the test account:");
  input.say(started.url);
  const code = codeOf(await answered, started.issuer);
  const { dpopKey, issuer } = started;
  return exchangeCode(context, {
    app,
    code,
    codeVerifier: new SealedSecret(verifier),
    redirectUri,
    loginHint: input.handle,
    ...(dpopKey === undefined ? {} : { dpopKey }),
    ...(issuer === undefined ? {} : { issuer }),
  });
}

/** Signs a person in through their browser and writes the credentials file of a live run. */
export async function signIn(context: AdapterContext, input: SignInInput): Promise<void> {
  checkTarget(input.credentialsPath);
  const server = createServer();
  let result: Awaited<ReturnType<typeof grant>>;
  try {
    result = await grant(context, input, server);
  } finally {
    server.close();
    server.closeAllConnections();
  }
  if (!("credential" in result) || result.identity === undefined) throw refusal("finish", result);
  const { credential, identity } = result;
  const file: z.infer<typeof credentialsFile> = {
    accessToken: credential.accessToken.expose(),
    dpopKey: credential.dpopPrivateJwk?.expose() ?? "",
    did: identity.providerAccountId,
    pdsHost: identity.instanceHost ?? "",
  };
  // The mode of a write applies to a new file alone, so one that exists is narrowed first.
  if (existsSync(input.credentialsPath)) chmodSync(input.credentialsPath, 0o600);
  writeFileSync(input.credentialsPath, `${JSON.stringify(file)}\n`, { mode: 0o600 });
  const seconds = credential.expiresInSeconds;
  input.say(`wrote ${input.credentialsPath}`);
  input.say(
    seconds === undefined
      ? "the server did not say how long the access token lives; run the live conformance at once"
      : `the access token lives ${Math.floor(seconds / 60)} minutes; the live run must finish in that time`,
  );
}
