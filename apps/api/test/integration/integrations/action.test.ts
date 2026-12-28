import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type ActionRun, release, runAction } from "../../support/integration-hosts.js";
import {
  type IntegrationsWorld,
  postCount,
  postText,
  startIntegrationsWorld,
} from "../../support/integrations-world.js";

let world: IntegrationsWorld;
beforeAll(async () => {
  world = await startIntegrationsWorld();
});
afterAll(async () => world.close());

const run = (event: unknown, change: Record<string, string> = {}): Promise<ActionRun> =>
  runAction(
    {
      server: world.origin,
      "api-key": world.key,
      "workspace-id": world.w.ws,
      "channel-id": world.w.channel,
      ...change,
    },
    event,
  );
const logOf = (result: ActionRun) => result.log.replace(`::add-mask::${world.key}`, "");

const HOSTILE = "$" + "{{ secrets.TOKEN }}\n::set-output name=post-id::forged\n`id` $(id) {url}";

it("posts release text as it is written, and prints and runs none of it", async () => {
  const event = release({ id: 1, name: "{url} ::error::named", body: HOSTILE });
  const result = await run(event, { "include-body": "true" });
  expect(result.code, result.log).toBe(0);
  for (const part of ["secrets.TOKEN", "set-output", "forged", "$(id)", "::error::"]) {
    expect(result.log).not.toContain(part);
  }
  const stored = await postText(world.w, result.outputs["post-id"] ?? "");
  const url = event.release.html_url;
  expect(stored).toContain(JSON.stringify(`{url} ::error::named ${url}\n\n${HOSTILE}`).slice(1, -1));
});

it("refuses a post that is too long instead of cutting it", async () => {
  const body = "long ".repeat(100);
  const change = { "include-body": "true", mode: "schedule", "schedule-at": "2099-01-05T09:00:00Z" };
  const result = await run(release({ id: 2, body }), change);
  expect(result.code).toBe(1);
  expect(result.log).toMatch(/validation_failed|unprocessable_content/);
  const made = result.outputs["post-id"];
  if (made !== undefined) expect(await postText(world.w, made)).toContain(body.trimEnd());
});

const DAY_AND_MORE = new Date(Date.now() - 24 * 3600_000).toISOString();
const OLD_OR_MISSING = [
  ["published 24 hours ago", release({ id: 4, published_at: DAY_AND_MORE })],
  ["without a publication time", release({ id: 5, published_at: null })],
  ["that is not a release", { repository: { full_name: "example/project" } }],
] as const;

it.each(OLD_OR_MISSING)("only drafts for an event %s", async (name, event) => {
  const before = await postCount(world.w);
  for (const change of [{ mode: "schedule", "schedule-at": "2099-01-05T09:00:00Z" }, { mode: "publish" }]) {
    const refused = await run(event, change);
    expect(refused.code).toBe(1);
    expect(logOf(refused)).toMatch(/draft/);
  }
  expect(await postCount(world.w)).toBe(before);
  const drafted = await run(event, { text: `A note on an event ${name}` });
  expect(drafted.code, drafted.log).toBe(0);
  expect(await postCount(world.w)).toBe(before + 1);
});

/** A server that answers every write with a conflict of the idempotency key. */
async function conflicting(reason: string) {
  const server = createServer((request, response) => {
    request.resume();
    response.writeHead(409, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { code: "conflict", details: { reason } } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return { url: `http://127.0.0.1:${port}`, close };
}

it.each(["idempotency_key_in_flight", "idempotency_key_consumed"])(
  "calls a conflict of the key in doubt, never a failure: %s",
  async (reason) => {
    const server = await conflicting(reason);
    try {
      const result = await run(release({ id: 8 }), { server: server.url });
      expect(result.code).toBe(1);
      expect(logOf(result)).toContain("the draft step may have happened");
    } finally {
      await server.close();
    }
  },
);

it("keeps the draft's id when the second step fails, and finishes that post on a re-run", async () => {
  const event = release({ id: 7 });
  const past = await run(event, { mode: "schedule", "schedule-at": "2001-01-05T09:00:00Z" });
  expect(past.code).toBe(1);
  expect(past.outputs["post-id"]).toBeTruthy();
  expect(logOf(past)).toMatch(/draft (exists|was (made|created))/i);
  const before = await postCount(world.w);
  const again = await run(event, { mode: "schedule", "schedule-at": "2099-01-05T09:00:00Z" });
  expect(again.code, again.log).toBe(0);
  expect(again.outputs["post-id"]).toBe(past.outputs["post-id"]);
  expect(await postCount(world.w)).toBe(before);
});
