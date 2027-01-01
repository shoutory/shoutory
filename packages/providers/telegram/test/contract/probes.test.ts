import { readFileSync } from "node:fs";
import { loadRecordedAnswers } from "@shoutory/provider-sdk/conformance/recorded/loader";
import { createPlaceholderMap } from "@shoutory/provider-sdk/conformance/recorded/placeholders";
import { recordingText } from "@shoutory/provider-sdk/conformance/recorded/record";
import {
  recordedAnswerProblems,
  runScenarios,
  simulatedClock,
  simulatorExchanges,
  throughTransport,
} from "@shoutory/provider-sdk/conformance/run";
import { onto } from "@shoutory/testkit/simulator/rewrite";
import { describe, expect, it } from "vitest";
import { telegramConformance } from "../../src/conformance.js";

const PROBES = [
  "photo-jpeg",
  "photo-png",
  "photo-webp",
  "photo-webp-moving",
  "send-gif",
  "send-video",
  "send-album",
  "caption-edit",
  "mention-unknown",
  "delete-probes",
];

const methodOf = (url: string) => url.slice(url.lastIndexOf("/") + 1);

interface Fault {
  readonly method: string;
  /** Telegram answers 400 or 502; the connection is cut after the send; or it is never made. */
  readonly kind: "refused" | "server" | "lost" | "unsent";
}

function faulted({ kind }: Fault): Response {
  if (kind === "refused")
    return Response.json({ ok: false, error_code: 400, description: "Bad Request" }, { status: 400 });
  if (kind === "server")
    return Response.json({ ok: false, error_code: 502, description: "Bad Gateway" }, { status: 502 });
  if (kind === "lost") throw new Error("the socket closed");
  throw Object.assign(new Error("refused"), { cause: { code: "ECONNREFUSED" } });
}

// Plays steps against a fresh simulator, noting each request, each "seen" and each line told to the person.
async function play(only: readonly string[], fault?: Fault) {
  const handle = await telegramConformance.startSimulator(simulatedClock());
  const events: string[] = [];
  const told: string[] = [];
  const bodies: Uint8Array[] = [];
  const state = new Map<string, string>();
  const send = throughTransport(onto(handle.url));
  const fetch: typeof send = async (input, init) => {
    const method = methodOf(String(input));
    events.push(method);
    if (init?.body instanceof Uint8Array) bodies.push(init.body);
    return method === fault?.method ? faulted(fault) : send(input, init);
  };
  let problem: string | undefined;
  let exchanges: Awaited<ReturnType<typeof runScenarios>> = [];
  try {
    exchanges = await runScenarios({
      conformance: telegramConformance,
      phase: 1,
      only,
      fetch,
      clock: simulatedClock(),
      account: handle.account,
      badAccount: handle.badAccount,
      visibility: "private",
      state,
      confirmSeen: async () => void events.push("seen"),
      notify: (line) => void told.push(line),
    });
  } catch (error) {
    problem = String(error);
  } finally {
    await handle.close();
  }
  return { exchanges, events, told, bodies, state, problem };
}

// The parts of a multipart body, as bytes: what each is called, what it says it is and what it holds.
function partsOf(body: Uint8Array) {
  const bytes = Buffer.from(body);
  const marker = bytes.subarray(0, bytes.indexOf("\r\n"));
  const parts: { name: string; filename?: string; type?: string; content: Buffer }[] = [];
  for (let at = 0; ; ) {
    const next = bytes.indexOf(marker, at + marker.length);
    if (next === -1) return parts;
    const part = bytes.subarray(at + marker.length + 2, next - 2);
    const split = part.indexOf("\r\n\r\n");
    const head = part.subarray(0, split).toString("utf8");
    const found = (pattern: RegExp) => pattern.exec(head)?.[1];
    const filename = found(/filename="([^"]*)"/);
    const type = found(/Content-Type: ([^\r\n]*)/i);
    parts.push({
      name: found(/ name="([^"]*)"/) ?? "",
      ...(filename === undefined ? {} : { filename }),
      ...(type === undefined ? {} : { type }),
      content: part.subarray(split + 4),
    });
    at = next;
  }
}

const probeFile = (name: string) => readFileSync(new URL(`../../probes/${name}`, import.meta.url));
const VIDEO_FACTS = { width: "96", height: "64", duration: "1" };

describe("the Telegram probes", () => {
  it("send every kind of post through the adapter and delete them all after they are seen", async () => {
    const { exchanges, events, state, problem } = await play(PROBES);
    expect(problem).toBeUndefined();
    expect(events).toEqual([
      "sendPhoto",
      "sendPhoto",
      "sendPhoto",
      "sendPhoto",
      "sendAnimation",
      "sendVideo",
      "sendMediaGroup",
      "sendPhoto",
      "editMessageCaption",
      "sendMessage",
      "seen",
      ...Array.from({ length: 10 }, () => "deleteMessage"),
    ]);
    expect(exchanges.filter((one) => one.response.status !== 200)).toEqual([]);
    expect(state.size).toBe(0);
  });
});

it("answers a Telegram file send with its chat, caption and media", async () => {
  const { exchanges } = await play(PROBES);
  const answers = exchanges.slice(0, 7).map((one) => JSON.parse(one.response.body ?? "{}").result);
  const shared = ["chat", "date", "message_id", "sender_chat"];
  const members = (message: object) => Object.keys(message).filter((key) => !shared.includes(key));
  expect(answers.slice(0, 6).map(members)).toEqual([
    ...Array.from({ length: 4 }, () => ["photo", "caption"]),
    ["document", "caption"],
    ["video", "caption"],
  ]);
  expect((answers[6] as object[]).map(members)).toEqual([
    ["media_group_id", "photo", "caption"],
    ["media_group_id", "video"],
  ]);
  expect(answers[0]).toMatchObject({ chat: { type: "channel" }, sender_chat: { type: "channel" } });
});

// The one animation a real send was recorded for came back as a document alone.
it("answers an animation with no member that only the docs name", async () => {
  const handle = await telegramConformance.startSimulator(simulatedClock());
  try {
    const form = new FormData();
    form.set("chat_id", "-100200300");
    form.set("animation", new Blob(["not a GIF"], { type: "video/mp4" }), "clip.mp4");
    const token = handle.account.accessToken.expose();
    const sent = await fetch(`${handle.url}/bot${token}/sendAnimation`, { method: "POST", body: form });
    const { result } = (await sent.json()) as { result: Record<string, unknown> };
    expect(Object.keys(result).filter((key) => key === "animation" || key === "document")).toEqual([
      "document",
    ]);
  } finally {
    await handle.close();
  }
});

describe("what each probe puts on the wire", () => {
  it.each([
    ["photo-jpeg", "photo", "photo.jpg", "image/jpeg", {}],
    ["photo-png", "photo", "photo.png", "image/png", {}],
    ["photo-webp", "photo", "photo.webp", "image/webp", {}],
    ["photo-webp-moving", "photo", "moving.webp", "image/webp", {}],
    ["send-gif", "animation", "moving.gif", "image/gif", {}],
    ["send-video", "video", "clip.mp4", "video/mp4", VIDEO_FACTS],
  ])("%s sends its own file as a %s", async (id, field, name, mime, facts) => {
    const [body] = (await play([id])).bodies;
    const parts = partsOf(body ?? new Uint8Array());
    const file = parts.find((part) => part.filename !== undefined);
    expect([file?.name, file?.type]).toEqual([field, mime]);
    expect(file?.content.equals(probeFile(name))).toBe(true);
    const stated = Object.fromEntries(
      parts
        .filter((part) => ["width", "height", "duration"].includes(part.name))
        .map((part) => [part.name, part.content.toString("utf8")]),
    );
    expect(stated).toEqual(facts);
  });

  it("send-album sends the photo and the video, the video with its shape and length", async () => {
    const [body] = (await play(["send-album"])).bodies;
    const parts = partsOf(body ?? new Uint8Array());
    const media = parts.find((part) => part.name === "media")?.content.toString("utf8") ?? "[]";
    expect(JSON.parse(media)).toEqual([
      expect.objectContaining({ type: "photo", media: "attach://file0" }),
      { type: "video", media: "attach://file1", width: 96, height: 64, duration: 1 },
    ]);
    const files = parts.filter((part) => part.filename !== undefined);
    expect(files.map((part) => part.type)).toEqual(["image/jpeg", "video/mp4"]);
    expect(files[0]?.content.equals(probeFile("photo.jpg"))).toBe(true);
    expect(files[1]?.content.equals(probeFile("clip.mp4"))).toBe(true);
  });

  it("names nobody who could exist in the unknown mention", async () => {
    const { exchanges } = await play(["mention-unknown"]);
    const name = /@(\w+)/.exec(String(exchanges[0]?.request.body))?.[1] ?? "";
    // A username is 5 to 32 characters (core.telegram.org/method/account.updateUsername, read 2026-12-29).
    expect(name.length).toBeGreaterThan(32);
  });
});

describe("a send or a delete that fails in a run", () => {
  it.each([
    ["photo-jpeg", "sendPhoto"],
    ["mention-unknown", "sendMessage"],
    ["write-old", "sendMessage"],
    ["utf16-count", "sendMessage"],
  ])("stop the run when the answer to the send of %s is lost", async (id, method) => {
    const { problem } = await play([id], { method, kind: "lost" });
    expect(problem).toMatch(new RegExp(`${id}.*lost`));
  });

  // The person reads why the run stopped: what the send came back as, and the status where the network answered.
  it.each([
    ["photo-jpeg", "sendPhoto", "lost", "(unknown)"],
    ["photo-jpeg", "sendPhoto", "server", "(unknown, status 502)"],
    ["write-old", "sendMessage", "server", "(unknown, status 502)"],
  ] as const)("say why the run of %s stopped after %s was %s", async (id, method, kind, why) => {
    const { problem } = await play([id], { method, kind });
    expect(problem).toContain(why);
  });

  it("stop the run when a probe's send never left", async () => {
    const { problem } = await play(["photo-jpeg", "send-gif"], { method: "sendPhoto", kind: "unsent" });
    expect(problem).toMatch(/photo-jpeg.*never left \(retryable_before_send\)/);
  });

  it("say which probe was refused and why, and go on", async () => {
    const { told, events, problem } = await play(["photo-jpeg", "send-gif"], {
      method: "sendPhoto",
      kind: "refused",
    });
    expect(problem).toBeUndefined();
    expect(told).toEqual(["photo-jpeg: the send was refused (http_400), so this post will be missing"]);
    expect(events).toEqual(["sendPhoto", "sendAnimation"]);
  });

  it.each(["write-old", "utf16-count"])("stop the run when the send of %s never left", async (id) => {
    const { problem } = await play([id], { method: "sendMessage", kind: "unsent" });
    expect(problem).toMatch(new RegExp(`${id}.*never left`));
  });

  it("say that the old post will be missing when its send is refused", async () => {
    const { told, problem } = await play(["write-old"], { method: "sendMessage", kind: "refused" });
    expect(problem).toBeUndefined();
    expect(told).toEqual(["write-old: the send was refused (http_400), so this post will be missing"]);
  });
});

describe("a bad credential that is taken, and a refused edit", () => {
  it("delete the post of a bad credential that was taken", async () => {
    const handle = await telegramConformance.startSimulator(simulatedClock());
    const send = throughTransport(onto(handle.url));
    const methods: string[] = [];
    const state = new Map<string, string>();
    try {
      await runScenarios({
        conformance: telegramConformance,
        phase: 1,
        only: ["refused-credential", "delete-probes"],
        // The network takes the bad credential as the good one.
        fetch: async (input, init) => {
          methods.push(methodOf(String(input)));
          const bad = handle.badAccount.accessToken.expose();
          return send(String(input).replace(bad, handle.account.accessToken.expose()), init);
        },
        clock: simulatedClock(),
        account: handle.account,
        badAccount: handle.badAccount,
        visibility: "private",
        state,
        confirmSeen: async () => undefined,
      });
    } finally {
      await handle.close();
    }
    expect(methods).toEqual(["sendMessage", "deleteMessage"]);
    expect(state.size).toBe(0);
  });

  it("say that a refused caption edit left the old caption", async () => {
    const { told, problem } = await play(["caption-edit"], { method: "editMessageCaption", kind: "refused" });
    expect(problem).toBeUndefined();
    expect(told).toEqual([expect.stringMatching(/^caption-edit: the edit was refused or lost/)]);
  });
});

describe("an edit or a delete that is refused in a run", () => {
  it.each([
    ["delete", ["publish", "delete"]],
    ["utf16-delete", ["utf16-count", "utf16-delete"]],
    ["delete-old", ["write-old", "delete-old"]],
  ])("record a refused %s as its answer and say which post is still there", async (_id, only) => {
    const { exchanges, told, problem } = await play(only, { method: "deleteMessage", kind: "refused" });
    expect(problem).toBeUndefined();
    expect(exchanges.at(-1)?.response.status).toBe(400);
    expect(told).toEqual([expect.stringMatching(/^the post t:\d+ is still there: .*http_400/)]);
  });

  it("stops and keeps the ids when a delete is refused", async () => {
    const { state, problem } = await play(["photo-jpeg", "delete-probes"], {
      method: "deleteMessage",
      kind: "refused",
    });
    expect(problem).toContain("delete-probes");
    expect(state.size).toBe(1);
  });
});

describe("the probes beside the full run", () => {
  it("are not part of a full run", async () => {
    expect(telegramConformance.probes?.map((probe) => probe.id)).toEqual(PROBES);
    const methods = (await simulatorExchanges(telegramConformance, onto)).map((one) =>
      methodOf(one.request.url),
    );
    expect(methods.filter((method) => /Photo|Video|Animation|MediaGroup|Caption/.test(method))).toEqual([]);
  });

  it("make a recording that names them and is compared with those alone", async () => {
    const only = ["photo-png", "delete-probes"];
    const made = await simulatorExchanges(telegramConformance, onto, only);
    const text = recordingText("simulator", made, createPlaceholderMap(), only);
    expect(loadRecordedAnswers(text).scenarios).toEqual(only);
    expect(made).toHaveLength(2);
    await expect(recordedAnswerProblems(telegramConformance, text, onto)).resolves.toEqual([]);
  });

  it.each([
    ["the full run", undefined],
    ["the probes", PROBES],
  ])("still compare equal when %s is cleaned as a live recording", async (_name, only) => {
    const made = await simulatorExchanges(telegramConformance, onto, only);
    const text = recordingText("live", made, createPlaceholderMap(), only);
    expect(text).not.toContain("Conformance run");
    await expect(recordedAnswerProblems(telegramConformance, text, onto)).resolves.toEqual([]);
  });
});

describe("the check before the first write", () => {
  it.each([
    ["a private channel", { type: "channel" }, undefined],
    [
      "a channel whose posts are forwarded to a group",
      { type: "channel", linked_chat_id: -100 },
      "the chat is linked to another chat",
    ],
  ])("answers for %s", async (_name, chat, expected) => {
    const handle = await telegramConformance.startSimulator(simulatedClock());
    await handle.close();
    const answer = await telegramConformance.verify?.({
      context: {
        fetch: async () => Response.json({ ok: true, result: chat }),
        now: () => new Date(0),
      },
      account: handle.account,
    } as unknown as Parameters<NonNullable<typeof telegramConformance.verify>>[0]);
    expect(answer).toBe(expected);
  });

  // Only an answer is a refusal: a line that failed or a server error is not.
  it.each([
    ["a refusal", "refused", "getChat was refused (permanent, status 400)"],
    ["a server error", "server", "getChat got no answer (retryable_before_send, status 502)"],
    ["a cut line", "lost", "getChat got no answer (unknown)"],
  ] as const)("says what became of the read after %s", async (_name, kind, expected) => {
    const handle = await telegramConformance.startSimulator(simulatedClock());
    await handle.close();
    const answer = await telegramConformance.verify?.({
      context: {
        fetch: async () => faulted({ method: "getChat", kind }),
        now: () => new Date(0),
      },
      account: handle.account,
    } as unknown as Parameters<NonNullable<typeof telegramConformance.verify>>[0]);
    expect(answer).toBe(expected);
  });
});
