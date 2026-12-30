import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  call,
  idemKey,
  keyFor,
  type McpWorld,
  startMcpWorld,
  tokenFor,
  waitingRequest,
} from "../support/mcp-world.js";
import { issue, seedClient } from "../support/oauth-world.js";
import {
  createPost,
  editorHeaders,
  ifMatch,
  marked,
  markedPost,
  markOfId,
  marksOf,
  plantMark,
  seedAnswer,
} from "../support/provenance-world.js";
import {
  bearer,
  dataOf,
  errorOf,
  plantPost,
  postsPath,
  send,
  variantOf,
} from "../support/public-posts-world.js";

// Who may say that a text was written with AI: the server computes it from the answers it holds, keeps it when a
// client does not speak of it, and lets only a signed-in person take it off.
let w: McpWorld;
beforeAll(async () => {
  w = await startMcpWorld();
}, 60_000);
afterAll(() => w.fx.close());

const variantWith = (text: string, ids: string[], level?: string) => ({
  ...variantOf(w.channel, text),
  ai_assisted: { ...(level === undefined ? {} : { level }), generation_ids: ids },
});
const autosave = (post: string, version: string, variant: object) =>
  send(w, "PATCH", postsPath(w.wsA, `/${post}`), {
    headers: ifMatch(w, version),
    body: { draft: { variants: [variant] } },
  });
const templatesPath = () => `/api/v1/workspaces/${w.wsA}/templates`;
const saveTemplate = (draft: object[], postId?: string) =>
  send(w, "POST", templatesPath(), {
    headers: editorHeaders(w),
    body: {
      name: `template-${randomUUID()}`,
      draft: { variants: draft },
      ...(postId === undefined ? {} : { post_id: postId }),
    },
  });
const statusAndCode = async (answer: Response) => [answer.status, (await errorOf(answer))?.code];

describe("the level the server computes", () => {
  it.each([
    ["the accepted answer word for word, sent as some", "an accepted answer", "some", "full"],
    ["a changed text, sent as full", "an accepted answer, edited", "full", "some"],
  ] as const)("ignores the level a client sends for %s", async (_what, text, sent, expected) => {
    const answer = await seedAnswer(w, "an accepted answer");
    const made = await createPost(w, [variantWith(text, [answer], sent)]);
    expect(await marksOf(w, made.post)).toEqual(marked(markOfId(answer, expected)));
  });

  it("counts an answer a saved text names, whether or not the call that accepts it arrived", async () => {
    const answer = await seedAnswer(w, "taken without a word", { accepted: false });
    const made = await createPost(w, [variantWith("taken without a word", [answer])]);
    expect(await marksOf(w, made.post)).toEqual(marked(markOfId(answer)));
  });

  it("lowers the level to none when the last kept part is taken out", async () => {
    const answer = await seedAnswer(w, "a kept part");
    const made = await createPost(w, [variantWith("a kept part", [answer])]);
    const saved = await autosave(made.post, made.version, variantWith("written by hand", []));
    expect(saved.status).toBe(200);
    expect(await marksOf(w, made.post)).toEqual(marked(null));
  });
});

describe("which generation ids a draft may name", () => {
  it("refuses an id that is not this workspace's and keeps the one already on the post", async () => {
    const source = await markedPost(w);
    const kept = await autosave(
      source.post,
      source.version,
      variantWith("hello", source.mark.generation_ids),
    );
    expect(await statusAndCode(kept)).toEqual([200, undefined]);
    const elsewhere = await seedAnswer(w, "another workspace", { workspace: w.other, person: w.foreign });
    const version = (await dataOf(kept)).version_id as string;
    for (const id of [elsewhere, randomUUID()]) {
      const refused = await autosave(source.post, version, variantWith("hello again", [id]));
      expect(refused.status).toBe(422);
    }
    expect(await marksOf(w, source.post)).toEqual(marked(source.mark));
  });

  it("refuses a forged id on a template's save", async () => {
    const source = await markedPost(w);
    const honest = await saveTemplate([variantOf(w.channel, "plain")]);
    expect(honest.status).toBe(201);
    const refused = await saveTemplate([variantWith("forged", [randomUUID()])]);
    expect(refused.status).toBe(422);
    // The same answer for an id that another post of the workspace holds: it is not this template's to name.
    const borrowed = await saveTemplate([variantWith("borrowed", source.mark.generation_ids)]);
    expect(borrowed.status).toBe(422);
  });

  it("keeps the ids of the post a new template names, after its answers are gone", async () => {
    const source = await markedPost(w);
    const draft = [variantWith("hello", source.mark.generation_ids)];
    const made = await saveTemplate(draft, source.post);
    expect(await statusAndCode(made)).toEqual([201, undefined]);
    const template = (await dataOf(made)).id as string;
    const applied = await send(w, "POST", `${templatesPath()}/${template}/apply`, {
      headers: editorHeaders(w),
      body: {},
    });
    expect(applied.status).toBe(201);
    expect(await marksOf(w, (await dataOf(applied)).id as string)).toEqual(marked(source.mark));
  });

  it("answers a named post of another workspace as one that is not there, and takes no id from it", async () => {
    const theirs = await send(w, "POST", postsPath(w.other), {
      headers: { cookie: w.foreign.cookie, "idempotency-key": randomUUID() },
      body: { draft: { variants: [variantOf(w.otherChannel)] } },
    });
    const post = (await dataOf(theirs)).id as string;
    const draft = [variantWith("hello", [randomUUID()])];
    const answers = await Promise.all(
      [post, randomUUID()].map(async (named) => statusAndCode(await saveTemplate(draft, named))),
    );
    expect(answers[0]).toEqual([404, "not_found"]);
    expect(answers[1]).toEqual(answers[0]);
  });
});

describe("who may take the mark off", () => {
  it("keeps the ids for a draft that does not name them", async () => {
    const source = await markedPost(w);
    const saved = await autosave(
      source.post,
      source.version,
      variantOf(w.channel, "edited by an old client"),
    );
    expect(saved.status).toBe(200);
    expect(await marksOf(w, source.post)).toEqual(marked({ ...source.mark, level: "some" }));
  });

  it("takes them off for a signed-in person's empty list", async () => {
    const source = await markedPost(w);
    const saved = await autosave(source.post, source.version, variantWith("hello", []));
    expect(await statusAndCode(saved)).toEqual([200, undefined]);
    expect(await marksOf(w, source.post)).toEqual(marked(null));
  });

  it("keeps the ids where only the language of a channel's version changes", async () => {
    const source = await markedPost(w);
    const saved = await autosave(source.post, source.version, {
      ...variantOf(w.channel, "hello"),
      locale: "ar",
    });
    expect(saved.status).toBe(200);
    expect(await marksOf(w, source.post)).toEqual(marked(source.mark));
  });
});

const machines = {
  "an API key": async () => (await keyFor(w, ["drafts:create", "posts:read", "posts:schedule"])).key,
  "an app's grant": async () => {
    const scope = "drafts:create posts:read posts:schedule";
    const clientId = await seedClient(w, { scopes: [...scope.split(" "), "offline_access"] });
    const issued = await issue(w, w.editor, { clientId, workspaceIds: [w.wsA], scope });
    return issued.access;
  },
};

const empty = () => ({ draft: { variants: [variantWith("hello", [])] } });
const routes = {
  create: async (token: string) => {
    const answer = await send(w, "POST", postsPath(w.wsA), {
      headers: { ...bearer(token), "idempotency-key": randomUUID() },
      body: empty(),
    });
    return { answer, source: undefined };
  },
  autosave: async (token: string) => {
    const source = await markedPost(w);
    const answer = await send(w, "PATCH", postsPath(w.wsA, `/${source.post}`), {
      headers: { ...bearer(token), "if-match": `"${source.version}"` },
      body: empty(),
    });
    return { answer, source };
  },
  "edit of a published post": async (token: string) => {
    const planted = await plantPost(w, "published");
    const source = { ...planted, mark: markOfId(randomUUID()) };
    await plantMark(w, source.post, source.mark, [w.channel]);
    const answer = await send(w, "POST", postsPath(w.wsA, `/${source.post}/edit`), {
      headers: { ...bearer(token), "if-match": `"${source.version}"`, "idempotency-key": randomUUID() },
      body: empty(),
    });
    return { answer, source };
  },
};

describe("what a machine may not do to the mark", () => {
  const refusals = (Object.keys(machines) as (keyof typeof machines)[]).flatMap((who) =>
    (Object.keys(routes) as (keyof typeof routes)[]).map((route) => ({ who, route })),
  );

  it.each(refusals)("refuses an empty list from $who on $route", async ({ who, route }) => {
    const { answer, source } = await routes[route](await machines[who]());
    expect(answer.status).toBe(403);
    if (source) expect(await marksOf(w, source.post)).toMatchObject({ recorded: [source.mark] });
  });

  // The save route is for people in the app: a machine is turned away at its door.
  it.each(Object.keys(machines) as (keyof typeof machines)[])("takes no save from %s", async (who) => {
    const source = await markedPost(w);
    const answer = await send(w, "POST", postsPath(w.wsA, `/${source.post}/save`), {
      headers: { ...bearer(await machines[who]()), "if-match": `"${source.version}"` },
      body: empty(),
    });
    expect(answer.status).toBe(401);
    expect(await marksOf(w, source.post)).toMatchObject({ recorded: [source.mark] });
  });

  it("gives the MCP edit tool no field that names ids, and refuses one it does not know", async () => {
    const source = await markedPost(w);
    const token = await tokenFor(w, w.editor, [w.wsA], ["drafts:create", "posts:read"]);
    const answer = await call(w, token, "update_post", {
      workspace_id: w.wsA,
      idempotency_key: idemKey("update"),
      post_id: source.post,
      version_id: source.version,
      text: "from an agent",
      ai_assisted: { generation_ids: [] },
    });
    expect(answer.isError || answer.error !== undefined).toBe(true);
    expect(await marksOf(w, source.post)).toMatchObject({ recorded: [source.mark] });
  });
});

describe("what an approver of the team is shown", () => {
  const read = async (path: string) => {
    const answer = await send(w, "GET", path, { headers: { cookie: w.owner.cookie } });
    expect(answer.status).toBe(200);
    const text = await answer.text();
    expect(text).not.toContain("generation_ids");
    return JSON.parse(text).data;
  };

  it("names what AI wrote on the request page, in the inbox and across clients, and no answer's id", async () => {
    const request = await waitingRequest(w);
    const post = await w.fx.admin(
      async (client) =>
        (await client.query("SELECT post_id FROM app.approval_requests WHERE id = $1", [request])).rows[0]
          .post_id as string,
    );
    const inbox = `/api/v1/workspaces/${w.ws}/approval-requests`;
    const allClients = `/api/v1/organizations/${w.org}/all-clients/approvals`;
    const rowOf = (items: { request_id: string }[]) => items.find((item) => item.request_id === request);

    expect((await read(`${inbox}/${request}`)).variants[0]).not.toHaveProperty("ai_assisted");
    expect(rowOf((await read(inbox)).items)).not.toHaveProperty("ai_assisted");

    await plantMark(w, post, markOfId(randomUUID(), "some"), [w.channel]);
    expect((await read(`${inbox}/${request}`)).variants[0].ai_assisted).toBe("some");
    expect(rowOf((await read(inbox)).items)).toMatchObject({ ai_assisted: true });
    expect(rowOf(await read(allClients))).toMatchObject({ ai_assisted: true });
  });
});
