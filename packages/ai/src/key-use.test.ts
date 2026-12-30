import { randomBytes, randomUUID } from "node:crypto";
import type { AiProviderKind } from "@shoutory/core/ai";
import { aiKeyAad } from "@shoutory/core/ai/key-aad";
import { EnvelopeError, SealedSecret, seal } from "@shoutory/core/crypto";
import { EnvKeyProvider } from "@shoutory/core/keys";
import { describe, expect, it, vi } from "vitest";
import { openKeyClient, type StoredAiKey, sourceKeyClient } from "./key-use.js";

const KEY = "ai-key-use-canary-0001";
const keys = new EnvKeyProvider({
  SHOUTORY_ACTIVE_KEY_ID: "k1",
  SHOUTORY_KEK_K1: Buffer.alloc(32, 7).toString("base64"),
});

function stored(kind: AiProviderKind, server: StoredAiKey["server"], key = KEY): StoredAiKey {
  const id = randomUUID();
  const scopeId = randomUUID();
  const salt = randomBytes(32);
  const sealed = seal(key, aiKeyAad(scopeId, id, 1), keys, salt);
  return { id, kind, scopeId, generation: 1, salt, sealed, server };
}

/** The hosts a client was bound to, and what it then sent. */
function wire() {
  const bound: string[] = [];
  const send = vi.fn<typeof fetch>(async () => new Response('{"data":[]}', { status: 200 }));
  return {
    bound,
    send,
    fetchFor: (base: URL) => {
      bound.push(base.href);
      return send;
    },
    asked: () => {
      const [input, init] = send.mock.calls[0] ?? [];
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      const key = headers.get("x-api-key") ?? headers.get("authorization")?.replace("Bearer ", "");
      return { url: `${url.origin}${url.pathname}`, key };
    },
  };
}

const SERVER = { scheme: "https", host: "llm.example.test", port: 8443, basePath: "/proxy/v1" } as const;

describe("a stored key opened for use", () => {
  it.each([
    ["openai", null, "https://api.openai.com/v1"],
    ["anthropic", null, "https://api.anthropic.com/v1"],
    ["groq", null, "https://api.groq.com/openai/v1"],
    ["deepseek", null, "https://api.deepseek.com/"],
    ["openai_compatible", SERVER, "https://llm.example.test:8443/proxy/v1"],
  ] as const)("goes to the one host of its kind or entry: %s", async (kind, server, base) => {
    const { fetchFor, bound, asked } = wire();
    await openKeyClient(stored(kind, server), keys, fetchFor).listModels();
    expect(bound).toEqual([base]);
    expect(asked()).toEqual({ url: `${base.replace(/\/$/, "")}/models`, key: KEY });
  });

  it("does not open under another owner, id or generation", () => {
    const held = stored("openai", null);
    const { fetchFor } = wire();
    for (const change of [{ scopeId: randomUUID() }, { id: randomUUID() }, { generation: 2 }])
      expect(() => openKeyClient({ ...held, ...change }, keys, fetchFor)).toThrow(EnvelopeError);
  });

  it("that is no header value answers rejected_key and sends nothing", async () => {
    const { fetchFor, send } = wire();
    const client = openKeyClient(stored("openai", null, `${KEY}\nx`), keys, fetchFor);
    await expect(client.listModels()).rejects.toMatchObject({ errorClass: "rejected_key" });
    expect(send).not.toHaveBeenCalled();
  });

  it("of a server kind without its entry is refused before anything is bound", () => {
    const { fetchFor, bound } = wire();
    expect(() => openKeyClient(stored("openai_compatible", null), keys, fetchFor)).toThrow();
    expect(bound).toEqual([]);
  });

  it("from a key source goes to the vendor's host", async () => {
    const { fetchFor, asked } = wire();
    await sourceKeyClient("groq", new SealedSecret(KEY), fetchFor).listModels();
    expect(asked()).toEqual({ url: "https://api.groq.com/openai/v1/models", key: KEY });
  });
});
