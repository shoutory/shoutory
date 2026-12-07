import type { Discovery } from "./discovery.js";

/** The client of one organization's provider, as the token endpoint knows it. */
export interface TokenClient {
  readonly clientId: string;
  readonly clientSecret: string;
}

/**
 * One call to the token endpoint, redirects refused. The client secret goes where the provider says it accepts it:
 * in the Authorization header when that is the only method listed, in the form body otherwise.
 */
export function tokenRequest(
  fetchWith: typeof fetch,
  client: TokenClient,
  found: Pick<Discovery, "tokenEndpoint" | "tokenAuthBasicOnly">,
  body: URLSearchParams,
): Promise<Response> {
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
    accept: "application/json",
  };
  if (found.tokenAuthBasicOnly) {
    const basic = Buffer.from(
      `${encodeURIComponent(client.clientId)}:${encodeURIComponent(client.clientSecret)}`,
    ).toString("base64");
    headers.authorization = `Basic ${basic}`;
  } else {
    body.set("client_id", client.clientId);
    body.set("client_secret", client.clientSecret);
  }
  return fetchWith(found.tokenEndpoint, {
    method: "POST",
    headers,
    body: body.toString(),
    redirect: "manual",
  });
}
