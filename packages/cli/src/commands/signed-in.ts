import { z } from "zod";
import { environmentOf, KEY_VARIABLE, SERVER_VARIABLE } from "../auth/environment.js";
import { currentSignIn } from "../auth/refresh.js";
import { readCredential } from "../auth/store.js";
import { type Context, type Input, textFlag } from "../command.js";
import { CliError, EXIT } from "../errors.js";
import { type Api, answerOf, parseServerUrl, send } from "../http.js";

const principalAnswer = z.object({
  data: z.object({
    principal: z.object({ kind: z.enum(["api_key", "oauth_grant"]), name: z.string().nullable() }),
    workspaces: z.array(z.object({ id: z.uuid(), name: z.string(), scopes: z.array(z.string()) })),
  }),
});

export type Principal = z.infer<typeof principalAnswer>["data"];

/** Who the credential is and where it reaches. */
export async function readPrincipal(api: Api): Promise<Principal> {
  const response = await send(api, { method: "GET", path: "/api/v1/me" });
  return (await answerOf(response, principalAnswer, [api.token ?? ""])).data;
}

function whoIs({ kind, name }: Principal["principal"]): string {
  if (kind === "api_key") return name ? `API key ${name}` : "an API key that reaches no workspace";
  return name || "an account with no name";
}

export function principalLines({ principal, workspaces }: Principal): string[] {
  const who = whoIs(principal);
  // The words for a key with no name already say that it reaches none.
  if (principal.kind === "api_key" && !principal.name) return [`Signed in as ${who}.`];
  if (workspaces.length === 0) return [`Signed in as ${who}.`, "This sign-in reaches no workspace yet."];
  return [
    `Signed in as ${who}.`,
    "Workspaces:",
    ...workspaces.map((one) => `  ${one.name}  ${one.id}  (${one.scopes.join(", ")})`),
  ];
}

// A stored sign-in goes to the server it was made on and to no other.
async function sameServer(context: Context, named: string): Promise<void> {
  const stored = await readCredential(context);
  if (stored === undefined || parseServerUrl(named).origin === parseServerUrl(stored.server).origin) return;
  throw new CliError(
    EXIT.usage,
    `${SERVER_VARIABLE} names another server than the stored sign-in; set ${KEY_VARIABLE} too, or unset it`,
  );
}

/**
 * Where to send and what to sign with: the key of the environment and the server named beside it, else the stored
 * sign-in on its own server, with a token that is good now.
 */
export async function signedInApi(context: Context): Promise<Api & { readonly token: string }> {
  const named = environmentOf(context.env);
  const { transport } = context;
  if (named.key !== undefined) {
    const server = context.server ?? named.server;
    if (server === undefined) {
      throw new CliError(EXIT.usage, `${KEY_VARIABLE} needs ${SERVER_VARIABLE} or --server`);
    }
    return { server: parseServerUrl(server), transport, token: named.key };
  }
  if (context.server !== undefined) {
    throw new CliError(EXIT.usage, `--server goes with ${KEY_VARIABLE}; a sign-in is used on its own server`);
  }
  if (named.server !== undefined) await sameServer(context, named.server);
  const { server, token } = await currentSignIn(context);
  return { server: parseServerUrl(server), transport, token };
}

// An id goes into a path, so nothing else is taken for one.
export function idOf(value: string | undefined, what: string): string {
  const read = z.uuid().safeParse(value);
  if (read.success) return read.data.toLowerCase();
  throw new CliError(EXIT.usage, `give ${what} as an id`);
}

/** The workspace named on the command line, or the only one the sign-in reaches. */
export async function workspaceOf(input: Input, api: Api): Promise<string> {
  const named = textFlag(input, "workspace");
  if (named !== undefined) return idOf(named, "--workspace");
  const { workspaces } = await readPrincipal(api);
  const [only, ...more] = workspaces;
  if (only !== undefined && more.length === 0) return only.id;
  throw new CliError(
    EXIT.usage,
    only === undefined ? "this sign-in reaches no workspace" : "name one workspace with --workspace <id>",
    workspaces.map((one) => `  ${one.name}  ${one.id}`),
  );
}

export async function read<T>(api: Api & { token: string }, path: string, schema: z.ZodType<T>): Promise<T> {
  return answerOf(await send(api, { method: "GET", path }), schema, [api.token]);
}
