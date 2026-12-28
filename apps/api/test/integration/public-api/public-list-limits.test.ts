import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { send, startWorld, type World } from "../../support/public-posts-world.js";

// The routes come from the published document, so a list added later is held to the same bound.
const document = JSON.parse(readFileSync(new URL("../../../openapi/v1.json", import.meta.url), "utf8")) as {
  paths: Record<string, { get?: { parameters?: { in: string; name: string }[] } }>;
};
const LISTS = Object.entries(document.paths)
  .filter(([, item]) => item.get?.parameters?.some((one) => one.in === "query" && one.name === "limit"))
  .map(([path]) => path);

let w: World;
beforeAll(async () => {
  // The webhook routes exist only with an egress; a list read sends nothing.
  const webhooks = { fetch: () => Promise.reject(new Error("unused")), lookup: () => Promise.resolve([]) };
  w = await startWorld({ webhooks });
}, 120_000);
afterAll(() => w.fx.close());

describe("a public list asked for more than a page holds", () => {
  it("is found in the document", () => {
    expect(LISTS.length).toBeGreaterThan(0);
  });

  it.each(LISTS)("answers 400 to limit=101 on %s", async (path) => {
    const at = path.replace("{workspace_id}", w.ws).replace(/\{[a-z_]+\}/g, () => randomUUID());

    const answer = await send(w, "GET", `${at}?limit=101`, { headers: { cookie: w.owner.cookie } });

    expect(answer.status, await answer.clone().text()).toBe(400);
  });
});
