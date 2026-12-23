// The webhook endpoint a workflow's trigger owns on the server.
import { randomUUID } from "node:crypto";
import type { HookContext, Values } from "../../host";
import { call, keyOf, Refusal, segment } from "../../request";

interface Endpoint {
  readonly id: string;
  readonly url: string;
  readonly version: number;
  readonly secret?: string;
}

const pathOf = (id: string): string => `/webhook-endpoints/${segment(id, "the endpoint id")}`;

/** The server hides an address's query, so two addresses are told apart by origin and path. */
function placeOf(address: string): string {
  const url = new URL(address);
  return `${url.origin}${url.pathname}`;
}

/** The endpoint as the server has it, or nothing when it has none of that id. */
async function find(context: HookContext, id: string): Promise<Endpoint | undefined> {
  try {
    return (await call(context, { method: "GET", path: pathOf(id) })) as Endpoint;
  } catch (error) {
    if (error instanceof Refusal && error.status === 404) return undefined;
    throw error;
  }
}

export async function remove(context: HookContext, id: string): Promise<void> {
  const found = await find(context, id);
  if (!found) return;
  const key = keyOf("webhook.delete", id, found.version);
  await call(context, { method: "DELETE", path: pathOf(id), ifMatch: found.version, key });
}

/** Removes the one endpoint at this address, whose secret nobody holds. With two or more, none is safe to remove. */
async function removeOrphan(context: HookContext, url: string): Promise<void> {
  const listed = (await call(context, { method: "GET", path: "/webhook-endpoints?limit=100" })) as Endpoint[];
  const here = listed.filter((one) => placeOf(one.url) === placeOf(url));
  if (here.length > 1)
    throw new Error(
      `more than one webhook endpoint has the address ${placeOf(url)}: delete the unused one first`,
    );
  if (here[0]) await remove(context, here[0].id);
}

export async function create(context: HookContext, url: string, events: string[]): Promise<Endpoint> {
  const { workspaceId } = await context.getCredentials("shoutoryApi");
  const body = { url, event_types: events };
  const post = async (key: string) =>
    (await call(context, { method: "POST", path: "/webhook-endpoints", body, key })) as Endpoint;
  try {
    return await post(keyOf("webhook.create", workspaceId, body));
  } catch (error) {
    // The first answer was lost, and the secret is shown once only.
    if (!(error instanceof Refusal && error.reason === "idempotency_key_consumed")) throw error;
    await removeOrphan(context, url);
    return post(randomUUID());
  }
}

export const kept = (data: Values): string | undefined =>
  typeof data.endpointId === "string" && typeof data.secret === "string" ? data.endpointId : undefined;

/**
 * An endpoint of another address does not count, and stays: a copy of this n8n's data may share it with another one.
 * One that is switched off counts, so that it stays off.
 */
export async function exists(context: HookContext, data: Values, url: string): Promise<boolean> {
  const id = kept(data);
  const found = id === undefined ? undefined : await find(context, id);
  return found !== undefined && placeOf(found.url) === placeOf(url);
}
