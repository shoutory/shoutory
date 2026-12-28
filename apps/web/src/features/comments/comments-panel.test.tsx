import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  click,
  closeApp,
  json,
  openApp,
  pageOf,
  refusal,
  settle,
  uuidWorkspaces,
} from "../../../test/support/app";
import { byId as byTestId, field, typeInto } from "../../../test/support/composer-api";
import {
  CHANNEL_ONE,
  detailAnswer,
  detailTarget,
  POST_WS,
  type PostApi,
  postId,
  stubPostApi,
  VERSION,
  variantId,
} from "../../../test/support/post-api";

// The comments of a post: what each state says, who can apply, that nothing shows as done before the server
// answered, and that a comment's words are text and never markup.
afterEach(closeApp);

const PATH = `/w/${POST_WS}/posts/${postId(1)}`;
const COMMENT = (n: number) => `0190a000-0000-7000-8000-00000000f${String(n).padStart(3, "0")}`;
const row = (n: number, change: Record<string, unknown> = {}) => ({
  id: COMMENT(n),
  version_id: VERSION,
  anchor: { variant: { channel_id: CHANNEL_ONE, locale: "en" }, start: 6, end: 10, quote: "from" },
  anchor_state: "current",
  visibility: "team",
  author_kind: "member",
  can_change_visibility: true,
  body: `comment ${n}`,
  suggestion: null,
  applied_version_id: null,
  resolved_at: null,
  created_at: "2026-12-04T10:00:00.000Z",
  ...change,
});
const list = (rows: unknown[]) => json({ data: rows, meta: { next_cursor: null } });
const asRole = (role: string, type = "agency") =>
  pageOf([
    {
      id: POST_WS,
      organization_id: "o1",
      name: "Acme Connect",
      slug: "acme-connect",
      role,
      archived_at: null,
      avatar: null,
      organization_type: type,
    },
  ]);

type Comments = NonNullable<PostApi["comments"]>;
async function visit(comments: Comments, extra: PostApi = {}, locale: "en" | "ar" = "en") {
  const stub = stubPostApi({
    workspaces: uuidWorkspaces(),
    ...extra,
    comments,
    postDetail: () => detailAnswer([detailTarget({ variant_id: variantId(1) })]),
  });
  const opened = await openApp(PATH, locale);
  await settle();
  return { stub, ...opened };
}
const called = (stub: ReturnType<typeof stubPostApi>, method: string, part: string) =>
  stub.mock.calls
    .filter(([url, init]) => url.includes(part) && (init?.method ?? "GET") === method)
    .map(([, init]) => ({
      body: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined,
      headers: (init?.headers ?? {}) as Record<string, string>,
    }));
const shown = (id: string) => byTestId(id)?.textContent ?? null;
const held = (id: string) => byTestId(id)?.getAttribute("aria-disabled") === "true";
const showing =
  (...rows: unknown[]): Comments =>
  (call) =>
    call.method === "GET" ? list(rows) : undefined;

async function openBox() {
  await click(byTestId("comment-whole-post") as HTMLElement);
  await settle();
}

describe("the list", () => {
  it("says there are no comments yet, and offers a comment on the whole post", async () => {
    await visit(showing());
    expect(shown("comments-empty")).toBe("No comments yet.");
    expect(byTestId("comment-whole-post")).not.toBeNull();
  });

  it.each([
    ["a comment where it was written", row(1), ["Team only"], []],
    ["a comment for the client", row(1, { visibility: "client" }), ["Visible to client"], []],
    ["a resolved comment", row(1, { resolved_at: "2026-12-04T11:00:00.000Z" }), ["Resolved"], []],
    ["a comment whose text changed", row(1, { anchor_state: "text_changed" }), ["Text changed"], []],
    ["a comment whose text moved", row(1, { anchor_state: "moved" }), ["The text moved"], []],
    ["a comment left through a preview link", row(1, { author_kind: "share" }), ["From a preview link"], []],
    ["a comment of a member", row(1), [], ["From a preview link"]],
  ])("shows %s", async (_name, comment, words, absent) => {
    await visit(showing(comment));
    const item = shown("comment") ?? "";
    for (const word of words) expect(item).toContain(word);
    for (const word of absent) expect(item).not.toContain(word);
  });

  it("shows a comment's words as text, never as markup", async () => {
    const body = '<script>alert(1)</script><img src="x" onerror="alert(2)">';
    await visit(showing(row(1, { body, suggestion: { replacement: '<b onclick="x()">no</b>' } })));
    const item = byTestId("comment") as HTMLElement;
    expect(item.textContent).toContain(body);
    expect(item.querySelector("script, img, b")).toBeNull();
  });

  it("says nothing for the first 300 ms of loading and then says it is loading", async () => {
    await visit((call) => (call.method === "GET" ? new Promise<Response>(() => undefined) : undefined));
    expect(document.body.textContent).not.toContain("Loading comments");
    await act(async () => new Promise((done) => setTimeout(done, 350)));
    expect(document.body.textContent).toContain("Loading comments");
  });

  it("says the person has no access when the list answers 403, with no retry", async () => {
    await visit((call) => (call.method === "GET" ? refusal("forbidden", 403) : undefined));
    expect(document.body.textContent).toContain("You are not allowed to do this.");
    const retry = [...document.querySelectorAll("button")].find((b) => b.textContent === "Retry");
    expect(retry).toBeUndefined();
  });

  it("says it could not load the comments, and reads them again on retry", async () => {
    let reads = 0;
    await visit((call) => {
      if (call.method !== "GET") return undefined;
      reads += 1;
      return reads === 1 ? refusal("service_unavailable", 503) : list([row(1)]);
    });
    expect(document.body.textContent).toContain("We could not load the comments");
    const retry = [...document.querySelectorAll("button")].find((b) => b.textContent === "Retry");
    await click(retry as HTMLElement);
    await settle();
    expect(shown("comment")).toContain("comment 1");
  });
});

describe("the name a visitor typed", () => {
  it.each([
    ["as text and not verified", { author_kind: "share", author_name: "<b>Sam</b>" }, true],
    ["on no member's comment", {}, false],
  ])("is shown %s", async (_title, change, named) => {
    await visit(showing(row(1, change)));
    const item = shown("comment") ?? "";
    expect(item.includes("<b>Sam</b>")).toBe(named);
    expect(item.includes("not verified")).toBe(named);
  });
});

describe("a new comment", () => {
  it("starts at Team only, says so, and says who sees it before a client one is sent", async () => {
    const { stub } = await visit(showing());
    await openBox();
    const radio = (id: string) => byTestId(id)?.querySelector<HTMLInputElement>('input[type="radio"]');
    expect(radio("comment-visibility-team")?.checked).toBe(true);
    expect(shown("comment-visibility-note")).toBe("Only your team sees this comment.");
    await click(radio("comment-visibility-client") as HTMLElement);
    expect(shown("comment-visibility-note")).toBe("The client will see this comment.");
    typeInto(field("comment-body"), "Please check the date");
    await click(byTestId("comment-send") as HTMLElement);
    await settle();
    expect(called(stub, "POST", "/comments")[0]?.body).toEqual({
      version_id: VERSION,
      anchor: null,
      visibility: "client",
      body: "Please check the date",
      suggestion: null,
    });
  });

  it("offers no visibility choice in a personal organization and sends a team-only comment", async () => {
    const { stub } = await visit(showing(row(1)), { workspaces: asRole("owner", "personal") });
    expect(byTestId("comment-chip")).toBeNull();
    expect(byTestId("comment-visibility-control")).toBeNull();
    await openBox();
    expect(byTestId("comment-visibility-team")).toBeNull();
    expect(byTestId("comment-visibility-note")).toBeNull();
    typeInto(field("comment-body"), "Just a note");
    await click(byTestId("comment-send") as HTMLElement);
    await settle();
    expect(called(stub, "POST", "/comments")[0]?.body).toMatchObject({ visibility: "team" });
  });

  it("shows nothing as sent until the server answers, and is busy meanwhile", async () => {
    let answer: (response: Response) => void = () => undefined;
    let rows: unknown[] = [];
    await visit((call) => {
      if (call.method === "POST") return new Promise<Response>((resolve) => (answer = resolve));
      return list(rows);
    });
    await openBox();
    typeInto(field("comment-body"), "Looks good");
    await click(byTestId("comment-send") as HTMLElement);
    expect(byTestId("comment-send")?.getAttribute("aria-busy")).toBe("true");
    expect(byTestId("comments-empty")).not.toBeNull();
    rows = [row(1, { body: "Looks good" })];
    await act(async () => answer(json({ data: row(1, { body: "Looks good" }) }, 201)));
    await settle();
    expect(byTestId("comment-popover")).toBeNull();
    expect(shown("comment")).toContain("Looks good");
  });
});

describe("the list while it reads again after a send", () => {
  it("keeps its rows on screen until the new answer arrives", async () => {
    let reads = 0;
    let release: (response: Response) => void = () => undefined;
    await visit((call) => {
      if (call.method === "POST") return json({ data: row(2) }, 201);
      reads += 1;
      if (reads === 1) return list([row(1)]);
      return new Promise<Response>((resolve) => (release = resolve));
    });
    await openBox();
    typeInto(field("comment-body"), "Another");
    await click(byTestId("comment-send") as HTMLElement);
    await settle();
    expect(reads).toBe(2);
    expect(shown("comment")).toContain("comment 1");
    expect(document.querySelector('[role="status"][aria-busy="true"]')).toBeNull();
    await act(async () => release(list([row(1), row(2)])));
    await settle();
    expect(document.querySelectorAll('[data-testid="comment"]')).toHaveLength(2);
  });
});

describe("a comment that cannot be sent", () => {
  it("will not send an empty comment", async () => {
    const { stub } = await visit(showing());
    await openBox();
    expect(held("comment-send")).toBe(true);
    await click(byTestId("comment-send") as HTMLElement);
    expect(called(stub, "POST", "/comments")).toHaveLength(0);
  });

  it("keeps what was typed and says it was not sent when the server refuses", async () => {
    await visit((call) => (call.method === "POST" ? refusal("not_found", 404) : list([])));
    await openBox();
    typeInto(field("comment-body"), "Keep this text");
    await click(byTestId("comment-send") as HTMLElement);
    await settle();
    expect(document.body.textContent).toContain("We could not send this comment");
    expect(field("comment-body").value).toBe("Keep this text");
  });

  it.each([
    ["a lost answer", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["a server failure", () => refusal("internal_error", 500)],
  ])("after %s says the comment may have been sent", async (_name, lost) => {
    await visit((call) => (call.method === "POST" ? lost() : list([])));
    await openBox();
    typeInto(field("comment-body"), "Keep this text");
    await click(byTestId("comment-send") as HTMLElement);
    await settle();
    expect(document.body.textContent).toContain("Your comment may have been sent");
    expect(document.body.textContent).not.toContain("We could not send this comment");
  });

  it("does not say a change to a comment failed when its answer is lost", async () => {
    await visit((call) =>
      call.method === "POST"
        ? Promise.reject(new TypeError("Failed to fetch"))
        : list([row(1, { suggestion: { replacement: "out of" } })]),
    );
    await click(byTestId("comment-apply") as HTMLElement);
    await settle();
    expect(document.body.textContent).toContain("We could not confirm whether this was done");
    expect(document.body.textContent).not.toContain("We could not do that");
  });

  it("says the version has the most comments it can hold when the server refuses at the cap", async () => {
    await visit((call) =>
      call.method === "POST" ? refusal("limit_reached", 409, { reason: "comment_cap" }) : list([]),
    );
    await openBox();
    typeInto(field("comment-body"), "Keep this text");
    await click(byTestId("comment-send") as HTMLElement);
    await settle();
    expect(document.body.textContent).toContain("This version has the most comments it can hold");
    expect(field("comment-body").value).toBe("Keep this text");
  });
});

describe("a comment on selected words", () => {
  it("says to select words first when nothing is selected", async () => {
    await visit(showing());
    window.getSelection()?.removeAllRanges();
    await click(byTestId("comment-on-selection") as HTMLElement);
    expect(shown("comment-pick-note")).toContain("Select the words to comment on first");
    expect(byTestId("comment-popover")).toBeNull();
  });

  it("anchors a comment on the selected words, with the quote shown", async () => {
    const { stub } = await visit(showing());
    const paragraph = byTestId("target-text") as HTMLElement;
    const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT);
    const node = walker.nextNode() as Text;
    const start = (node.data ?? "").indexOf("from");
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, start + 4);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);
    await click(byTestId("comment-on-selection") as HTMLElement);
    await settle();
    expect(shown("comment-quote")).toContain("from");
    typeInto(field("comment-body"), "Say it differently");
    typeInto(field("comment-replacement"), "out of");
    await click(byTestId("comment-send") as HTMLElement);
    await settle();
    expect(called(stub, "POST", "/comments")[0]?.body).toMatchObject({
      anchor: { variant: { channel_id: CHANNEL_ONE }, start: 6, end: 10, quote: "from" },
      suggestion: { replacement: "out of" },
    });
  });
});

describe("a suggestion", () => {
  const suggestion = { replacement: "out of" };

  it("is applied with the version on screen, and the post is read again", async () => {
    const { stub } = await visit((call) => {
      if (call.method === "POST" && call.path.endsWith("/apply")) return json({ data: {} });
      return call.method === "GET" ? list([row(1, { suggestion })]) : undefined;
    });
    const reads = called(stub, "GET", `/posts/${postId(1)}`).length;
    await click(byTestId("comment-apply") as HTMLElement);
    await settle();
    expect(called(stub, "POST", "/apply")[0]?.headers).toMatchObject({ "If-Match": `"${VERSION}"` });
    expect(called(stub, "GET", `/posts/${postId(1)}`).length).toBeGreaterThan(reads);
  });

  it.each([
    ["en", "Saved as version 3. It will publish only once the post is scheduled again."],
    ["ar", "حُفظ كنسخة 3. لن يُنشر إلا بعد جدولة المنشور من جديد."],
  ] as const)("says in %s what an applied suggestion became and when it publishes", async (locale, words) => {
    await visit(
      (call) => {
        if (call.method === "POST" && call.path.endsWith("/apply")) {
          return json({ data: { id: postId(1), version_id: VERSION, version_no: 3, pending_changes: [] } });
        }
        return call.method === "GET" ? list([row(1, { suggestion })]) : undefined;
      },
      {},
      locale,
    );
    await click(byTestId("comment-apply") as HTMLElement);
    await settle();
    expect(shown("comment-applied-note")).toBe(words);
    expect(byTestId("comment-applied-note")?.getAttribute("role")).toBe("status");
  });

  it.each([
    ["anchor_moved", "The text changed, so this suggestion cannot be applied."],
    ["not_open_suggestion", "Someone already applied or resolved this suggestion."],
    ["request_already_open", "Wait for the decision, or take the request back."],
  ])("explains a refusal of %s", async (reason, words) => {
    await visit((call) => {
      if (call.method === "POST") return refusal("conflict", 409, { reason });
      return list([row(1, { suggestion })]);
    });
    await click(byTestId("comment-apply") as HTMLElement);
    await settle();
    expect(document.body.textContent).toContain(words);
  });

  it("is held for a viewer, with the reason, and sends nothing", async () => {
    const { stub } = await visit(showing(row(1, { suggestion })), { workspaces: asRole("viewer") });
    expect(held("comment-apply")).toBe(true);
    expect(document.body.textContent).toContain("Only an editor can apply a suggestion.");
    await click(byTestId("comment-apply") as HTMLElement);
    expect(called(stub, "POST", "/apply")).toHaveLength(0);
  });
});

describe("resolving and who sees a comment", () => {
  it.each([
    ["resolves", row(1), "comment-resolve", "/resolve"],
    ["reopens", row(1, { resolved_at: "2026-12-04T11:00:00.000Z" }), "comment-reopen", "/reopen"],
  ])("%s a comment", async (_name, comment, button, suffix) => {
    const { stub } = await visit((call) => (call.method === "POST" ? json({ data: {} }) : list([comment])));
    await click(byTestId(button) as HTMLElement);
    await settle();
    expect(called(stub, "POST", `/comments/${COMMENT(1)}${suffix}`)).toHaveLength(1);
  });
});

const radios = () => byTestId("comment")?.querySelectorAll<HTMLInputElement>('input[type="radio"]');

describe("who sees a comment", () => {
  it("offers the visibility control only where the server says the caller may change it", async () => {
    await visit(showing(row(1, { can_change_visibility: false })));
    expect(byTestId("comment-chip")?.textContent).toBe("Team only");
    expect(byTestId("comment-visibility-control")).toBeNull();
  });
});

describe("showing a comment to the client", () => {
  it("asks before a comment becomes visible to the client, and sends only on confirm", async () => {
    const { stub } = await visit((call) =>
      call.method === "PATCH" ? json({ data: row(1) }) : list([row(1)]),
    );
    await click(radios()?.item(1) as HTMLElement);
    await settle();
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain(
      "The client's reviewers will see this comment.",
    );
    expect(called(stub, "PATCH", `/comments/${COMMENT(1)}`)).toHaveLength(0);
    await click(byTestId("comment-visibility-cancel") as HTMLElement);
    await settle();
    expect(called(stub, "PATCH", `/comments/${COMMENT(1)}`)).toHaveLength(0);
    await click(radios()?.item(1) as HTMLElement);
    await settle();
    await click(byTestId("comment-visibility-confirm") as HTMLElement);
    await settle();
    expect(called(stub, "PATCH", `/comments/${COMMENT(1)}`)[0]?.body).toEqual({ visibility: "client" });
  });

  it("makes a client comment team only without asking", async () => {
    const { stub } = await visit((call) =>
      call.method === "PATCH" ? json({ data: row(1) }) : list([row(1, { visibility: "client" })]),
    );
    await click(radios()?.item(0) as HTMLElement);
    await settle();
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(called(stub, "PATCH", `/comments/${COMMENT(1)}`)[0]?.body).toEqual({ visibility: "team" });
  });
});

describe("every comment action while offline", () => {
  it("holds Send, Resolve and Apply with the reason and sends nothing", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    window.dispatchEvent(new Event("offline"));
    const { stub } = await visit(showing(row(1, { suggestion: { replacement: "out of" } })));
    const reason = "You are offline. This needs the server.";
    for (const id of ["comment-resolve", "comment-apply"]) {
      expect(held(id)).toBe(true);
      await click(byTestId(id) as HTMLElement);
    }
    await openBox();
    typeInto(field("comment-body"), "Hello");
    expect(held("comment-send")).toBe(true);
    await click(byTestId("comment-send") as HTMLElement);
    await settle();
    expect(document.body.textContent).toContain(reason);
    expect(called(stub, "POST", "/comments")).toHaveLength(0);
    expect(called(stub, "POST", "/resolve")).toHaveLength(0);
    expect(called(stub, "POST", "/apply")).toHaveLength(0);
    vi.restoreAllMocks();
  });

  it("holds the visibility control, with the reason", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    window.dispatchEvent(new Event("offline"));
    const { stub } = await visit(showing(row(1)));
    expect(byTestId("comment-visibility-control")?.querySelector('[aria-readonly="true"]')).not.toBeNull();
    expect(shown("comment-visibility-held")).toBe("You are offline. This needs the server.");
    await click(radios()?.item(1) as HTMLElement);
    await settle();
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(called(stub, "PATCH", "/comments")).toHaveLength(0);
    vi.restoreAllMocks();
  });
});

const own = (change: Record<string, unknown> = {}) => row(1, { can_edit: true, can_delete: true, ...change });

describe("editing and deleting a comment", () => {
  it("offers neither unless the server says so, and marks an edited one", async () => {
    await visit(showing(row(1, { edited_at: "2026-12-04T11:00:00.000Z" })));
    expect(byTestId("comment-edit")).toBeNull();
    expect(byTestId("comment-delete")).toBeNull();
    expect(shown("comment-edited")).toBe("Edited");
  });

  it("saves the new words through the server", async () => {
    const shows = showing(own());
    const saved = () => json({ data: { id: COMMENT(1) } });
    const { stub } = await visit((call) => (call.method === "PATCH" ? saved() : shows(call)));
    await click(byTestId("comment-edit") as HTMLElement);
    typeInto(field("comment-edit-body"), "  better words ");
    await click(byTestId("comment-edit-save") as HTMLElement);
    await settle();
    expect(called(stub, "PATCH", `/comments/${COMMENT(1)}`)[0]?.body).toEqual({ body: "better words" });
    expect(byTestId("comment-edit-body")).toBeNull();
  });

  it("moves focus to the words to edit and back to Edit, and says why empty words cannot be saved", async () => {
    await visit(showing(own()));
    await click(byTestId("comment-edit") as HTMLElement);
    expect(document.activeElement).toBe(byTestId("comment-edit-body"));
    typeInto(field("comment-edit-body"), " ");
    expect(byTestId("comment-edit-save")?.parentElement?.textContent).toContain("Write the comment first");
    await click(byTestId("comment-edit-cancel") as HTMLElement);
    await settle();
    expect(document.activeElement).toBe(byTestId("comment-edit"));
  });

  it("keeps the editor and the typed words when the server refuses", async () => {
    const shows = showing(own());
    await visit((call) => (call.method === "PATCH" ? refusal("forbidden", 403) : shows(call)));
    await click(byTestId("comment-edit") as HTMLElement);
    typeInto(field("comment-edit-body"), "better words");
    await click(byTestId("comment-edit-save") as HTMLElement);
    await settle();
    expect((byTestId("comment-edit-body") as HTMLTextAreaElement | null)?.value).toBe("better words");
  });

  it("asks before it deletes, says it cannot be undone, and sends nothing on Cancel", async () => {
    const { stub } = await visit(showing(own()));
    await click(byTestId("comment-delete") as HTMLElement);
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain("cannot be undone");
    await click(byTestId("comment-delete-cancel") as HTMLElement);
    await settle();
    expect(called(stub, "DELETE", "/comments")).toHaveLength(0);
    await click(byTestId("comment-delete") as HTMLElement);
    await click(byTestId("comment-delete-confirm") as HTMLElement);
    await settle();
    expect(called(stub, "DELETE", `/comments/${COMMENT(1)}`)).toHaveLength(1);
  });
});

describe("a refused change of visibility", () => {
  it("changes who sees a comment only through the server, and says when it is refused", async () => {
    const { stub } = await visit((call) =>
      call.method === "PATCH" ? refusal("forbidden", 403, { reason: "not_author" }) : list([row(1)]),
    );
    await click(radios()?.item(1) as HTMLElement);
    await settle();
    await click(byTestId("comment-visibility-confirm") as HTMLElement);
    await settle();
    expect(called(stub, "PATCH", `/comments/${COMMENT(1)}`)[0]?.body).toEqual({ visibility: "client" });
    expect(document.body.textContent).toContain("You cannot make this change to someone else's comment.");
    expect(shown("comment-chip")).toBe("Team only");
  });
});
