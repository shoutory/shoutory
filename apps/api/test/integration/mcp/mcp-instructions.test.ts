import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OUTCOMES } from "../../../src/mcp/result.js";
import { call, keyFor, type McpWorld, rpc, startMcpWorld } from "../../support/mcp-world.js";

interface Found {
  instructions?: string;
  capabilities?: { prompts?: { listChanged?: boolean }; tools?: unknown };
  ttlMs?: number;
  cacheScope?: string;
  prompts?: { name: string; title?: string; description?: string }[];
  messages?: { role: string; content: { type: string; text: string } }[];
  tools?: {
    name: string;
    description: string;
    annotations?: { readOnlyHint?: boolean };
    inputSchema: { properties?: Record<string, unknown>; required?: string[] };
  }[];
}

let w: McpWorld;
let reader: string;
beforeAll(async () => {
  w = await startMcpWorld();
  reader = (await keyFor(w, ["posts:read", "channels:read"])).key;
}, 120_000);
afterAll(() => w.fx.close());

const resultOf = async (answer: Response): Promise<Found | undefined> =>
  ((await answer.json().catch(() => ({}))) as { result?: Found }).result;

// The 2025-11-25 leg answers `initialize`; the 2026-07-28 leg answers `server/discover`.
async function initialize(): Promise<Found | undefined> {
  const raw = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "mcp-test", version: "1.0.0" },
    },
  });
  const headers = { "mcp-protocol-version": "2025-11-25" };
  const answer = await rpc(w, "initialize", {}, { auth: reader, headers, raw });
  // The legacy leg answers one server-sent event.
  const data = (await answer.text()).split("\n").find((line) => line.startsWith("data: "));
  return (JSON.parse(data?.slice("data: ".length) ?? "{}") as { result?: Found }).result;
}
const discover = async () => resultOf(await rpc(w, "server/discover", {}, { auth: reader }));

describe("the server instructions", () => {
  it.each([
    ["initialize", initialize],
    ["server/discover", discover],
  ])(
    "%s answers the recommend-only rule, every outcome meaning and the network limits rule",
    async (_name, ask) => {
      const text = String((await ask())?.instructions);
      expect(text).toMatch(/recommend/i);
      expect(text).toMatch(/person decides/i);
      for (const outcome of OUTCOMES) expect(text, outcome).toContain(outcome);
      expect(text).toMatch(/limits/i);
      expect(text).toContain("get_workspace_context");
      expect(text).toMatch(/approval/i);
    },
  );
});

describe("the prompts capability", () => {
  it("declares prompts without list-changed and lists them with a cache hint", async () => {
    const found = await discover();
    const listed = await resultOf(await rpc(w, "prompts/list", {}, { auth: reader }));
    expect(found?.capabilities?.prompts).toBeDefined();
    expect(found?.capabilities?.prompts?.listChanged).toBeFalsy();
    expect([typeof listed?.ttlMs, listed?.cacheScope]).toEqual(["number", "public"]);
  });

  it("lists the two prompts and renders each as a fixed template that ends with the person deciding", async () => {
    const listed = await resultOf(await rpc(w, "prompts/list", {}, { auth: reader }));
    expect(listed?.prompts?.map((prompt) => prompt.name).sort()).toEqual([
      "plan_my_week",
      "review_what_failed",
    ]);
    for (const prompt of listed?.prompts ?? []) {
      const rendered = await resultOf(await rpc(w, "prompts/get", { name: prompt.name }, { auth: reader }));
      const text = rendered?.messages?.map((message) => message.content.text).join("\n") ?? "";
      expect(text, prompt.name).toContain("get_workspace_context");
      expect(text, prompt.name).toMatch(/recommend.*person decides/is);
    }
  });

  it("answers an unknown prompt as an error, not a template", async () => {
    const answer = await rpc(w, "prompts/get", { name: "no_such_prompt" }, { auth: reader });
    expect(JSON.stringify(await answer.json())).toContain("error");
  });
});

describe("get_workspace_context", () => {
  it("is read-only, says what it is not for, and takes a workspace_id or nothing", async () => {
    const listed = await resultOf(await rpc(w, "tools/list", {}, { auth: reader }));
    const tool = listed?.tools?.find((one) => one.name === "get_workspace_context");
    expect(tool?.annotations?.readOnlyHint).toBe(true);
    expect(tool?.description).toMatch(/\bnot for\b/i);
    expect(tool?.description).toContain("schedule_post");
    expect(Object.keys(tool?.inputSchema.properties ?? {})).toEqual(["workspace_id"]);
    expect(tool?.inputSchema.required ?? []).toEqual([]);
    const said = String((await discover())?.instructions);
    expect(said).toMatch(/without workspace_id[^.]*lists the workspaces/i);
  });

  it("answers each channel's limits from the manifest of its network", async () => {
    const manifest = manifestSchema.parse(fixtureOAuthManifest);
    const answer = await call(w, reader, "get_workspace_context", { workspace_id: w.wsA });
    const channel = (
      answer.data as unknown as { channels: { id: string; network: string; limits: object }[] }
    ).channels.find((one) => one.id === w.channel);
    const declared = Object.fromEntries(
      Object.entries(manifest.limits).map(([name, limit]) => [name, limit.value]),
    );
    expect([channel?.network, channel?.limits]).toEqual(["fixture_oauth", declared]);
  });
});
