export interface CallbackContext {
  readonly kind: "cimd" | "dcr" | "k08";
  readonly applicationType: "web" | "native";
  readonly authMethod: string;
  /** The HTTPS address of a CIMD client; its redirects must sit on its origin. */
  readonly clientId?: string;
}
export type CallbackVerdict = { readonly ok: true } | { readonly ok: false; readonly reason: string };

const MAX_URIS = 10;
const MAX_URI_LENGTH = 2048;
export const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);
const REFUSED_HOST_CHARS = /[*\s]/;

interface Listed {
  readonly host: string;
  readonly path: RegExp;
}
const EXACT = (path: string): RegExp => new RegExp(`^${path.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}$`);
// A Google id is one or more plain segments after /r/ or /a/.
const GOOGLE_PATH = /^\/(?:r|a)\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/;
// Each row is a production callback a client documents itself, or one that two independent maintained projects list.
// Only the client's own documented pattern (ChatGPT's id, Google's /r/ and /a/ paths) is more than an exact value, and
// a staging, testing or sandbox host is never listed.
const LISTED: readonly Listed[] = [
  { host: "claude.ai", path: EXACT("/api/mcp/auth_callback") },
  { host: "claude.com", path: EXACT("/api/mcp/auth_callback") },
  { host: "chatgpt.com", path: EXACT("/connector_platform_oauth_redirect") },
  { host: "chatgpt.com", path: /^\/connector\/oauth\/[A-Za-z0-9_-]+$/ },
  { host: "vscode.dev", path: EXACT("/redirect") },
  { host: "insiders.vscode.dev", path: EXACT("/redirect") },
  { host: "vertexaisearch.cloud.google.com", path: EXACT("/oauth-redirect") },
  { host: "www.cursor.com", path: EXACT("/agents/mcp/oauth/callback") },
  { host: "www.cursor.com", path: EXACT("/bot/mcp/oauth/callback") },
  { host: "global.consent.azure-apim.net", path: EXACT("/redirect") },
  { host: "teams.microsoft.com", path: EXACT("/api/platform/v1.0/oAuthRedirect") },
  { host: "grok.com", path: EXACT("/connectors-oauth-exchange-code/") },
  { host: "console.x.ai", path: EXACT("/connectors-oauth-exchange-code/") },
  ...["www.perplexity.ai", "www.perplexity.com", "enterprise.perplexity.ai", "enterprise.perplexity.com"].map(
    (host): Listed => ({ host, path: EXACT("/rest/connections/oauth_callback") }),
  ),
  { host: "oauth-redirect.googleusercontent.com", path: GOOGLE_PATH },
];
// The two private-use values admitted for a document or dynamic client, each exact: another path, host, query or
// scheme is refused, and a third-party app never takes one.
const PRIVATE_USE: ReadonlySet<string> = new Set([
  "cursor://anysphere.cursor-mcp/oauth/callback",
  "claude://claude.ai/mcp-auth-callback/sdk",
]);
// A callback on these hosts is never checked against the origin of a CIMD client: VS Code web is a shared redirect page.
const SHARED_REDIRECT_HOSTS: ReadonlySet<string> = new Set(["vscode.dev", "insiders.vscode.dev"]);

const refuse = (reason: string): CallbackVerdict => ({ ok: false, reason });
const ACCEPT: CallbackVerdict = { ok: true };

const parse = (text: string): URL | null => {
  try {
    const url = new URL(text);
    return url.href === text ? url : null;
  } catch {
    return null;
  }
};

const isLoopback = (url: URL): boolean => url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);

/** Whether a callback is one only a native app uses: the loopback or one of the two private-use values. */
export const isNativeUri = (text: string): boolean => {
  const url = parse(text);
  return PRIVATE_USE.has(text) || (url !== null && isLoopback(url));
};

function checkLoopback(context: CallbackContext): CallbackVerdict {
  if (context.applicationType !== "native") return refuse("a loopback callback is for a native client");
  if (context.authMethod !== "none") return refuse("a loopback callback needs authentication none");
  return ACCEPT;
}

const listedRow = (url: URL): Listed | undefined =>
  url.port === "" && url.search === ""
    ? LISTED.find((row) => row.host === url.hostname && row.path.test(url.pathname))
    : undefined;

function checkOrigin(url: URL, context: CallbackContext): CallbackVerdict {
  if (context.kind !== "cimd" || SHARED_REDIRECT_HOSTS.has(url.hostname)) return ACCEPT;
  const own = context.clientId === undefined ? null : parse(context.clientId);
  return own !== null && own.origin === url.origin
    ? ACCEPT
    : refuse("a callback must sit on the origin of the client_id");
}

// A third-party app may use its own address, but not one that imitates a listed client's host.
function checkOwnAddress(url: URL): CallbackVerdict {
  if (LISTED.some((row) => row.host === url.hostname)) return refuse("this host is a listed client's");
  if (LISTED.some((row) => url.hostname.includes(row.host)))
    return refuse("this host imitates a listed client");
  return ACCEPT;
}

function checkOne(text: string, context: CallbackContext): CallbackVerdict {
  const url = parse(text);
  if (url === null || url.hash !== "" || url.username !== "" || url.password !== "") {
    return refuse("not a plain absolute address");
  }
  if (PRIVATE_USE.has(text)) {
    return context.kind === "k08"
      ? refuse("a third-party app takes only https and loopback callbacks")
      : ACCEPT;
  }
  if (isLoopback(url)) return checkLoopback(context);
  if (
    url.protocol !== "https:" ||
    REFUSED_HOST_CHARS.test(url.hostname) ||
    LOOPBACK_HOSTS.has(url.hostname)
  ) {
    return refuse("only https addresses and the loopback are allowed");
  }
  if (listedRow(url)) return checkOrigin(url, context);
  return context.kind === "k08" ? checkOwnAddress(url) : refuse("this callback is not on the list");
}

/** Whether every callback of a registration may be registered for this kind of client; the first refusal wins. */
export function checkRedirectUris(uris: readonly string[], context: CallbackContext): CallbackVerdict {
  if (uris.length < 1 || uris.length > MAX_URIS) return refuse("one to ten callbacks are allowed");
  for (const uri of uris) {
    if (uri.length > MAX_URI_LENGTH) return refuse("a callback is too long");
    const verdict = checkOne(uri, context);
    if (!verdict.ok) return verdict;
  }
  return ACCEPT;
}
