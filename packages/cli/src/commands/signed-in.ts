import { z } from "zod";
import { currentSignIn } from "../auth/refresh.js";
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

/** The server of the stored sign-in, with a token that is good now. */
export async function signedInApi(context: Context): Promise<Api & { readonly token: string }> {
  const { server, token } = await currentSignIn(context);
  return { server: parseServerUrl(server), transport: context.transport, token };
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
