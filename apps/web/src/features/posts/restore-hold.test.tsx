import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  click,
  closeApp,
  confirmPassword,
  json,
  openApp,
  refusal,
  settle,
  uuidWorkspaces,
} from "../../../test/support/app";
import { typeInto } from "../../../test/support/composer-api";
import {
  CHANNEL_TWO,
  detailAnswer,
  detailTarget,
  operation,
  POST_WS,
  type PostApi,
  postId,
  stubPostApi,
  VERSION,
  variantId,
} from "../../../test/support/post-api";

afterEach(closeApp);

const HELD_AT = "2026-11-27T08:00:00.000Z";
const HOME = `/w/${POST_WS}/posts`;
const LIST = `/w/${POST_WS}/restore-hold`;
const PAGE = `/w/${POST_WS}/posts/${postId(1)}`;

const coming = (n: number, change: Record<string, unknown> = {}) => ({
  post_id: postId(n),
  due_at: "2026-12-01T09:00:00.000Z",
  held: false,
  missed: false,
  awaits_approval: false,
  excerpt: `Coming number ${n}`,
  ...change,
});
const listOf = (rows: unknown[], next: string | null = null, makers: Record<string, unknown[]> = {}) =>
  json({ data: rows, meta: { next_cursor: next, series: [], pools: [], feeds: [], ...makers } });

interface Restore {
  role?: string;
  /** The workspace carries the hold until a confirm is answered. */
  held?: boolean;
  list?: (query: URLSearchParams) => Response | Promise<Response>;
  confirm?: () => Response | Promise<Response>;
  wentOut?: () => Response;
  resume?: () => Response;
  schedule?: () => Response;
}
interface Sent {
  path: string;
  body: unknown;
  /** The post's version, where the request names the one it was read at. */
  version?: string;
}

// As the route: a page of more than 200 is refused.
function listed(restore: Restore, query: URLSearchParams) {
  if (Number(query.get("limit")) > 200) return refusal("unprocessable_content", 422);
  return restore.list?.(query) ?? listOf([coming(1)]);
}

const routesOf = (restore: Restore, lift: () => void) => ({
  "GET /restore-hold": (url: URL) => listed(restore, url.searchParams),
  "POST /restore-hold/confirm": async () => {
    const answer = await (restore.confirm?.() ?? json({ data: { confirmed: true } }));
    if (answer.ok) lift();
    return answer;
  },
  "POST /restore-hold/went-out": () =>
    restore.wentOut?.() ?? json({ data: { post_id: postId(1), variant_id: variantId(1) } }),
  "POST /resume": () => restore.resume?.() ?? json({ data: { post_id: postId(1), outcome: "resumed" } }, 202),
  "POST /schedule": () => restore.schedule?.() ?? json({ data: {} }, 500),
});

// The restore routes, laid over the post stubs; every write is kept so a row can say what was sent.
function stubRestore(restore: Restore, posts: PostApi) {
  let held = restore.held ?? true;
  const workspaces = () =>
    uuidWorkspaces(restore.role ?? "owner", { restore_hold_at: held ? HELD_AT : null })();
  const api = { workspaces, ...posts };
  const stub = stubPostApi(api);
  const routes = routesOf(restore, () => {
    held = false;
  });
  const sent: Sent[] = [];
  const answer = vi.fn((path: string, init?: RequestInit) => {
    const url = new URL(path, "http://same-origin.invalid");
    const method = init?.method ?? "GET";
    const found = Object.entries(routes).find(([key]) => {
      const [verb = "", end = ""] = key.split(" ");
      return verb === method && url.pathname.endsWith(end);
    });
    if (!found) return stub(path, init);
    const version = (init?.headers as Record<string, string> | undefined)?.["If-Match"];
    if (method === "POST")
      sent.push({
        path: url.pathname,
        body: JSON.parse(String(init?.body)),
        ...(version === undefined ? {} : { version }),
      });
    return Promise.resolve(found[1](url));
  });
  vi.stubGlobal("fetch", answer);
  return sent;
}

async function visit(path: string, restore: Restore = {}, posts: PostApi = {}, locale: "en" | "ar" = "en") {
  const sent = stubRestore(restore, posts);
  const opened = await openApp(path, locale);
  await settle();
  return { sent, ...opened };
}

const byId = (host: ParentNode, id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const all = (host: ParentNode, id: string) => [
  ...host.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`),
];
const text = (host: ParentNode, id: string) => byId(host, id)?.textContent;
async function press(host: ParentNode, id: string) {
  const button = byId(host, id);
  if (!button) throw new Error(`no ${id}`);
  click(button);
  await settle();
}

describe("the banner of a restored workspace", () => {
  it("tells who may answer that nothing is posted, with the way to the list", async () => {
    const { host } = await visit(HOME);
    expect(text(host, "restore-banner")).toContain(
      "Restored from a backup. Nothing is posted until you check the coming posts.",
    );
    expect(byId(host, "restore-banner-link")?.getAttribute("href")).toBe(LIST);
  });

  it("tells everyone else that an admin checks the posts, with no way to the list", async () => {
    const { host } = await visit(HOME, { role: "editor" });
    expect(text(host, "restore-banner")).toContain("until an admin checks the coming posts.");
    expect(byId(host, "restore-banner-link")).toBeNull();
  });

  it("is not there in a workspace that is not held", async () => {
    const { host } = await visit(HOME, { held: false });
    expect(byId(host, "restore-banner")).toBeNull();
  });
});

const makers = {
  series: [{ id: "r1", name: "Weekly tips" }],
  pools: [{ id: "e1", name: "Mornings" }],
  feeds: [{ id: "f1", name: "https://a.example.test/rss" }],
};

describe("the list of coming posts", () => {
  it("names each post with its time, a held one, a missed one and what will keep making posts", async () => {
    const rows = [coming(1, { held: true }), coming(2, { missed: true })];
    const { host } = await visit(LIST, { list: () => listOf(rows, null, makers) });
    const [held, missed] = all(host, "restore-post");
    expect(held?.textContent).toContain("Coming number 1");
    expect(held?.textContent).toContain("Held after a restore");
    expect(held?.querySelector("a")?.getAttribute("href")).toBe(PAGE);
    expect(missed?.textContent).toContain("Missed");
    const running = text(host, "restore-series");
    expect(running).toContain("What will keep making posts");
    expect(running).toContain("Weekly tips");
    expect(running).toContain("Mornings");
    expect(running).toContain("https://a.example.test/rss");
  });

  it.each([
    ["en", "Awaiting approval: it does not go out until it is approved."],
    ["ar", "بانتظار الموافقة: لا يُنشر قبل الموافقة عليه."],
  ] as const)("says in %s which posts await approval, and only of those", async (locale, words) => {
    const list = () => listOf([coming(1, { awaits_approval: true }), coming(2)]);
    const { host } = await visit(LIST, { list }, {}, locale);
    const rows = [...host.querySelectorAll('[data-testid="restore-post"]')];
    expect(rows.map((row) => row.textContent?.includes(words))).toEqual([true, false]);
  });

  it("shows more on asking, and offers to start only once the last page is on screen", async () => {
    const limits: (string | null)[] = [];
    const list = (query: URLSearchParams) => {
      limits.push(query.get("limit"));
      return query.has("cursor") ? listOf([coming(2)]) : listOf([coming(1)], "next-page");
    };
    const { host } = await visit(LIST, { list });
    expect(byId(host, "restore-confirm")).toBeNull();
    expect(text(host, "restore-more-follows")).toContain("More posts follow");
    await press(host, "restore-more");
    expect(all(host, "restore-post")).toHaveLength(2);
    expect(byId(host, "restore-more")).toBeNull();
    expect(byId(host, "restore-more-follows")).toBeNull();
    expect(byId(host, "restore-confirm")).not.toBeNull();
    expect(limits).toEqual(["200", "200"]);
    // The pressed button is gone: the focus goes to the first post it added.
    expect(document.activeElement).toBe(all(host, "restore-post")[1]?.querySelector("a"));
  });
});

describe("the confirm under the list of coming posts", () => {
  it("says when nothing is waiting, and still lets the workspace start", async () => {
    const { host } = await visit(LIST, { list: () => listOf([]) });
    expect(byId(host, "restore-empty")).not.toBeNull();
    expect(text(host, "restore-confirm")).toBe("Start posting");
  });

  it.each([
    ["a held post is listed", true, "Start posting the others"],
    ["none is held", false, "None of these has gone out. Start posting"],
  ])("never asks the person to vouch for a held post: %s", async (_when, held, words) => {
    const { host } = await visit(LIST, { list: () => listOf([coming(1, { held })]) });
    expect(text(host, "restore-confirm")).toBe(words);
  });

  it("does not say that every post goes out once it starts", async () => {
    const { host } = await visit(LIST, { list: () => listOf([coming(1, { held: true })]) });
    expect(host.textContent).toContain("each post that is not held goes out at its time");
    expect(host.textContent).toContain("A held post waits until you say what happened to it.");
  });

  it("offers to read again when the list could not be read", async () => {
    let reads = 0;
    const list = () => (++reads === 1 ? refusal("internal_error", 500) : listOf([coming(1)]));
    const { host } = await visit(LIST, { list });
    expect(byId(host, "restore-confirm")).toBeNull();
    await press(host, "restore-retry");
    expect(all(host, "restore-post")).toHaveLength(1);
  });

  it("shows a person without the permission that the page is not theirs", async () => {
    const { host } = await visit(LIST, { role: "editor", list: () => refusal("forbidden", 403) });
    expect(byId(host, "restore-confirm")).toBeNull();
    expect(byId(host, "restore-post")).toBeNull();
    expect(host.querySelector("h1")?.textContent).not.toBe("Coming posts");
  });
});

describe("starting to post again", () => {
  it("says it started only once the server has confirmed, and the banner goes", async () => {
    let answer: (response: Response) => void = () => undefined;
    const confirm = () => new Promise<Response>((done) => (answer = done));
    const { host, sent } = await visit(LIST, { confirm });
    await press(host, "restore-confirm");
    expect(byId(host, "restore-confirm")?.getAttribute("aria-disabled")).toBe("true");
    expect(byId(host, "restore-started")).toBeNull();
    await act(async () => answer(json({ data: { confirmed: true } })));
    await settle();
    expect(sent).toEqual([{ path: `/api/v1/workspaces/${POST_WS}/restore-hold/confirm`, body: {} }]);
    await vi.waitFor(() => expect(byId(host, "restore-started")).not.toBeNull());
    expect(document.activeElement).toBe(byId(host, "restore-started"));
    expect(byId(host, "restore-banner")).toBeNull();
  });

  it("says a confirm failed and keeps the button", async () => {
    const { host } = await visit(LIST, { confirm: () => refusal("conflict", 409) });
    await press(host, "restore-confirm");
    expect(byId(host, "restore-failed")).not.toBeNull();
    expect(byId(host, "restore-confirm")).not.toBeNull();
    expect(byId(host, "restore-started")).toBeNull();
  });
});

const waiting = {
  published_at: null,
  schedule_state: "scheduled",
  due_at: "2026-11-27T07:00:00.000Z",
  due_tz: "UTC",
  operation: null,
  hold_reason: "held_restore",
  actions: ["schedule", "unschedule", "duplicate"],
};
const begun = { hold_reason: "held_restore", actions: ["delete", "duplicate"] };
const showing = (change: Record<string, unknown>): PostApi => ({
  postDetail: () => detailAnswer([detailTarget(change)]),
});

describe("a post a restore holds, on its page", () => {
  it("asks to look at the channel and takes either answer", async () => {
    const { host } = await visit(PAGE, {}, showing(waiting));
    expect(text(host, "target-hold")).toBe("Held after a restore. Check Acme Page first.");
    expect(text(host, "restore-posted")).toBe("It was posted");
    expect(text(host, "restore-not-posted")).toBe("It was not posted");
  });

  it("records that it was posted, after the password", async () => {
    let asked = 0;
    const wentOut = () =>
      ++asked === 1 ? refusal("step_up_required", 403) : json({ data: { post_id: postId(1) } });
    const { host, sent } = await visit(PAGE, { wentOut }, showing(waiting));
    await press(host, "restore-posted");
    await confirmPassword();
    const path = `/api/v1/workspaces/${POST_WS}/posts/${postId(1)}/restore-hold/went-out`;
    expect(sent).toEqual([1, 2].map(() => ({ path, body: { variant_id: variantId(1) } })));
    expect(text(host, "post-result")).toBe("Recorded as published. It shows as confirmed by you.");
  });

  it("resumes a thread part of which is out, when it was not posted", async () => {
    const { host, sent } = await visit(PAGE, {}, showing(begun));
    await press(host, "restore-not-posted");
    const body = { channel_id: detailTarget().channel_id, variant_id: variantId(1) };
    expect(sent).toEqual([{ path: `/api/v1/workspaces/${POST_WS}/posts/${postId(1)}/resume`, body }]);
  });

  it("leaves the answer to the resolve dialog when the server lists it", async () => {
    const unsure = {
      ...begun,
      published_at: null,
      operation: operation({ state: "needs_human", effect: "possible", reason_code: "restored" }),
      actions: ["resolve", "duplicate"],
    };
    const { host } = await visit(PAGE, {}, showing(unsure));
    expect(byId(host, "target-hold")).not.toBeNull();
    expect(byId(host, "restore-posted")).toBeNull();
    expect(text(host, "target-meaning")).toContain("A backup was restored");
  });

  it("gives no answer to a person without the permission", async () => {
    const { host } = await visit(PAGE, { role: "editor" }, showing(waiting));
    expect(text(host, "target-hold")).toBe("Held after a restore until an admin checks it.");
    expect(byId(host, "restore-posted")).toBeNull();
    expect(byId(host, "restore-not-posted")).toBeNull();
  });
});

const comingStill = {
  ...waiting,
  due_at: "2026-12-01T09:00:00.000Z",
  hold_reason: null,
  may_have_gone_out: true,
};

describe("a post that may have been sent early after the backup, on its page", () => {
  it("offers only that it was posted, and records it", async () => {
    const { host, sent } = await visit(PAGE, {}, showing(comingStill));
    expect(text(host, "restore-posted")).toBe("It was posted");
    expect(byId(host, "restore-not-posted")).toBeNull();
    await press(host, "restore-posted");
    const path = `/api/v1/workspaces/${POST_WS}/posts/${postId(1)}/restore-hold/went-out`;
    expect(sent).toEqual([{ path, body: { variant_id: variantId(1) } }]);
  });

  it("gives no answer to a person who may not answer for a send", async () => {
    const { host } = await visit(PAGE, { role: "editor" }, showing(comingStill));
    expect(byId(host, "restore-posted")).toBeNull();
    expect(byId(host, "restore-not-posted")).toBeNull();
  });
});

describe("the warning that a post may have been sent early", () => {
  const BANNER = {
    en: "A post you sent early after the backup may show as still waiting.",
    ar: "قد يظهر منشورٌ نشرتَه مبكرًا بعد أخذ النسخة الاحتياطية على أنه ما زال ينتظر النشر.",
  };
  const COMING = {
    en: "Look on each network for every post listed here, also one whose time has not come: it may have been sent early after the backup. If you find it there, open it and choose “It was posted” before you start.",
    ar: "ابحث في كل شبكة عن كل منشور مدرج هنا، حتى الذي لم يحن موعده، فقد يكون نُشر مبكرًا بعد أخذ النسخة الاحتياطية. وإن وجدته منشورًا فافتحه واختر «نُشر» قبل أن تبدأ النشر.",
  };

  it.each(["en", "ar"] as const)("is in the banner, beside the way to the list (%s)", async (locale) => {
    const { host } = await visit(HOME, {}, {}, locale);
    expect(text(host, "restore-banner")).toContain(BANNER[locale]);
    expect(byId(host, "restore-banner-link")).not.toBeNull();
  });

  it.each(["en", "ar"] as const)("is on the page of coming posts (%s)", async (locale) => {
    const { host } = await visit(LIST, {}, {}, locale);
    expect(host.textContent).toContain(COMING[locale]);
  });
});

const NEW_TIME = "2099-01-05T09:00";
const scheduled = {
  post_id: postId(1),
  variant_ids: [variantId(2)],
  outcome: "scheduled",
  due_at: "2099-01-05T09:00:00.000Z",
  due_tz: "UTC",
};

// The held channel's answer "It was not posted", opened on the post's page beside a channel that is live.
async function answeringNewTime(
  change: Record<string, unknown> = {},
  post: Record<string, unknown> = {},
  schedule: Restore["schedule"] = () => json({ data: scheduled }),
) {
  const held = detailTarget({ ...waiting, variant_id: variantId(2), channel_id: CHANNEL_TWO, ...change });
  const posts = { postDetail: () => detailAnswer([detailTarget(), held], post) };
  const opened = await visit(PAGE, { schedule }, posts);
  await press(opened.host, "restore-not-posted");
  return opened;
}
const dialog = () => byId(document.body, "restore-new-time");
async function chooseTime() {
  typeInto(dialog()?.querySelector("input[type=datetime-local]") as HTMLInputElement, NEW_TIME);
  await settle();
}

describe("a new time for a held channel, from the post's page", () => {
  it("schedules the held channel beside a live one, and names only it", async () => {
    const { host, sent } = await answeringNewTime();
    expect(dialog()?.textContent).toContain("Look at Acme Shop first.");
    expect(dialog()?.textContent).not.toContain("Acme Page");
    expect(dialog()?.textContent).not.toContain("A client put this post on hold");
    await chooseTime();
    await press(document.body, "restore-save");
    const path = `/api/v1/workspaces/${POST_WS}/posts/${postId(1)}/schedule`;
    const body = {
      local_due: NEW_TIME,
      due_tz: "UTC",
      variant_ids: [variantId(2)],
      confirm_hold_release: true,
    };
    expect(sent).toEqual([{ path, body, version: `"${VERSION}"` }]);
    expect(text(host, "post-result")).toBe("Rescheduled.");
    expect(dialog()).toBeNull();
  });

  it("says a client holds it too before the press that lifts both", async () => {
    await answeringNewTime({ client_held: true });
    expect(dialog()?.textContent).toContain("Look at Acme Shop first.");
    expect(dialog()?.textContent).toContain(
      "A client put this post on hold too. Saving the new time lifts it.",
    );
  });

  it("asks once more where an approval would end", async () => {
    const { sent } = await answeringNewTime({}, { approval_covers: true });
    await chooseTime();
    await press(document.body, "restore-save");
    expect(byId(document.body, "approval-reset-note")).not.toBeNull();
    expect(sent).toEqual([]);
    await press(document.body, "restore-save");
    expect(sent).toHaveLength(1);
  });

  it("keeps a time that has passed in the dialog and sends nothing", async () => {
    const { sent } = await answeringNewTime();
    await press(document.body, "restore-save");
    expect(dialog()?.textContent).toContain("That time has passed.");
    expect(sent).toEqual([]);
  });

  it("shows a refusal in the dialog", async () => {
    const refused = () => refusal("conflict", 409, { reason: "post_in_flight" });
    await answeringNewTime({}, {}, refused);
    await chooseTime();
    await press(document.body, "restore-save");
    expect(dialog()?.querySelector('[data-testid="post-refusal"]')).not.toBeNull();
  });
});
