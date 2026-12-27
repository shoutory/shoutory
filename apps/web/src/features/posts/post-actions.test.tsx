import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { click, closeApp, json, openApp, refusal, settle, uuidWorkspaces } from "../../../test/support/app";
import {
  bodyOf,
  detailAnswer,
  detailTarget,
  OPERATION,
  operation,
  POST_WS,
  type PostApi,
  postId,
  stubPostApi,
  VERSION,
  variantId,
} from "../../../test/support/post-api";

afterEach(closeApp);

const PATH = `/w/${POST_WS}/posts/${postId(1)}`;
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

async function visit(api: PostApi = {}) {
  const stub = stubPostApi({ workspaces: uuidWorkspaces(), ...api });
  const opened = await openApp(PATH);
  await settle();
  return { stub, ...opened };
}
const byId = (host: ParentNode, id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const pending = {
  published_at: null,
  schedule_state: "scheduled",
  due_at: "2026-12-01T09:00:00.000Z",
  due_tz: "UTC",
  operation: operation({ state: "pending", effect: "none" }),
};
const target = (actions: string[], change: Record<string, unknown> = {}) =>
  detailTarget({ ...pending, actions, ...change });
const showing = (...targets: unknown[]): PostApi => ({ postDetail: () => detailAnswer(targets) });
const callsTo = (stub: ReturnType<typeof stubPostApi>, method: string, part: string) =>
  stub.mock.calls.filter(([url, init]) => url.includes(part) && (init?.method ?? "GET") === method);
const keyOf = (call: [path: string, init?: RequestInit | undefined] | undefined) =>
  (call?.[1]?.headers as Record<string, string> | undefined)?.["Idempotency-Key"];
function deferred() {
  let release: (answer: Response) => void = () => undefined;
  const promise = new Promise<Response>((resolve) => {
    release = resolve;
  });
  return { answer: () => promise, release };
}

describe("the buttons come only from the actions the server lists", () => {
  it.each<[string, string[], string[]]>([
    ["cancel", ["cancel"], ["action-cancel"]],
    ["unschedule", ["unschedule"], ["action-unschedule"]],
    ["edit", ["edit"], ["action-edit"]],
    ["schedule and publish now", ["schedule", "publish_now"], ["action-schedule", "action-publish_now"]],
    ["nothing", [], []],
  ])("a target that lists %s shows exactly those controls", async (_name, actions, shown) => {
    const { host } = await visit(showing(target(actions)));
    const all = [
      "action-cancel",
      "action-unschedule",
      "action-edit",
      "action-schedule",
      "action-publish_now",
    ];
    expect(all.filter((id) => byId(host, id) !== null)).toEqual(shown);
  });

  it("a waiting target whose list lacks cancel has no Cancel, whatever its state", async () => {
    const { host } = await visit(showing(target(["duplicate"])));
    expect(byId(host, "action-cancel")).toBeNull();
    expect(host.textContent).not.toContain("Cancel");
  });

  it("shows Cancel on the row with when it ends, without any press", async () => {
    const { host, stub } = await visit(showing(target(["cancel"])));
    expect(byId(host, "action-cancel")?.textContent).toBe("Cancel");
    expect(host.textContent).toContain("until sending starts");
    expect(callsTo(stub, "POST", "/cancel")).toHaveLength(0);
  });

  it("links Edit, Schedule and Publish now to the composer of this post", async () => {
    const { host } = await visit(showing(target(["edit", "schedule", "publish_now"])));
    const links = ["action-edit", "action-schedule", "action-publish_now"].map((id) =>
      byId(host, id)?.getAttribute("href"),
    );
    expect(links).toEqual(Array(3).fill(`${PATH}/edit`));
  });

  it("offers the copy only when the server lists duplicate, once for the whole post", async () => {
    const both = [target(["duplicate"]), target(["duplicate"], { variant_id: variantId(2) })];
    const { host } = await visit(showing(...both));
    expect(host.querySelectorAll('[data-testid="action-duplicate"]')).toHaveLength(1);
    closeApp();
    const none = await visit(showing(target([])));
    expect(byId(none.host, "action-duplicate")).toBeNull();
  });
});

describe("Cancel", () => {
  it("cancels the operation with a fresh key and reads the post again, which drops the button", async () => {
    let cancelled = false;
    const { host, stub } = await visit({
      postDetail: () =>
        detailAnswer([
          cancelled
            ? target([], { operation: operation({ state: "cancelled", effect: "none" }) })
            : target(["cancel"]),
        ]),
      cancel: () => {
        cancelled = true;
        return json({ data: { operation_id: OPERATION, state: "cancelled" } });
      },
    });
    click(byId(host, "action-cancel") as HTMLElement);
    await settle();
    const [call] = callsTo(stub, "POST", `/operations/${OPERATION}/cancel`);
    expect(keyOf(call)).toMatch(UUID_V7);
    expect(bodyOf(stub, "POST", "/cancel")).toEqual({});
    expect(byId(host, "action-cancel")).toBeNull();
    expect(byId(host, "target-word")?.textContent).toBe("Cancelled");
  });

  it("is busy and ignores a second press while the call runs", async () => {
    const wait = deferred();
    const { host, stub } = await visit({ ...showing(target(["cancel"])), cancel: wait.answer });
    const button = byId(host, "action-cancel") as HTMLElement;
    click(button);
    click(button);
    await settle();
    expect(callsTo(stub, "POST", "/cancel")).toHaveLength(1);
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(button.getAttribute("aria-disabled")).toBe("true");
    wait.release(json({ data: { operation_id: OPERATION, state: "cancelled" } }));
    await settle();
    expect(button.getAttribute("aria-busy")).toBeNull();
  });
});

describe("what is announced and where focus goes after an action", () => {
  const unscheduled = () => {
    let done = false;
    return {
      postDetail: () =>
        detailAnswer([
          done
            ? target([], { schedule_state: "draft", operation: null, due_at: null })
            : target(["unschedule"], { operation: null }),
        ]),
      unschedule: () => {
        done = true;
        return json({ data: { post_id: postId(1), variant_ids: [variantId(1)] } });
      },
    };
  };

  it("keeps one live region mounted for the headline and says what the action did", async () => {
    const { host } = await visit(unscheduled());
    const live = byId(host, "post-live");
    expect(live?.getAttribute("role")).toBe("status");
    expect(live?.contains(byId(host, "post-headline"))).toBe(true);
    expect(byId(host, "post-result")).toBeNull();
    click(byId(host, "action-unschedule") as HTMLElement);
    await settle();
    expect(byId(host, "post-live")).toBe(live);
    expect(live?.contains(byId(host, "post-result"))).toBe(true);
    expect(byId(host, "post-result")?.textContent).toMatch(/Unscheduled/);
    expect(live?.contains(byId(host, "post-headline"))).toBe(true);
  });

  it("moves focus to the heading of the row when the pressed button goes away", async () => {
    const { host } = await visit(unscheduled());
    const button = byId(host, "action-unschedule") as HTMLElement;
    button.focus();
    expect(document.activeElement).toBe(button);
    click(button);
    await settle();
    expect(byId(host, "action-unschedule")).toBeNull();
    expect(document.activeElement).toBe(byId(host, "target-heading"));
  });

  it("leaves focus with the refusal when the action is refused, and keeps the button", async () => {
    const { host } = await visit({ ...showing(target(["cancel"])), cancel: () => refusal("conflict", 409) });
    const button = byId(host, "action-cancel") as HTMLElement;
    button.focus();
    click(button);
    await settle();
    expect(byId(host, "action-cancel")).not.toBeNull();
    expect(byId(host, "post-refusal")?.contains(document.activeElement)).toBe(true);
  });
});

describe("reading the post again after an action", () => {
  it("reads once more when the action finished while another read was still running", async () => {
    let reads = 0;
    let release: (answer: Response) => void = () => undefined;
    const { host } = await visit({
      postDetail: () => {
        reads += 1;
        if (reads === 1) return detailAnswer([target(["cancel"])]);
        if (reads === 2) return new Promise<Response>((done) => (release = done));
        return detailAnswer([target([], { operation: operation({ state: "cancelled", effect: "none" }) })]);
      },
      cancel: () => json({ data: { operation_id: OPERATION, state: "cancelled" } }),
    });
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    click(byId(host, "action-cancel") as HTMLElement);
    await settle();
    expect(reads).toBe(2);
    release(detailAnswer([target(["cancel"])]));
    await settle();
    expect(reads).toBe(3);
    expect(byId(host, "action-cancel")).toBeNull();
    expect(byId(host, "target-word")?.textContent).toBe("Cancelled");
  });
});

describe("a refused Cancel", () => {
  it("sends a new key on each press after a refusal", async () => {
    const { host, stub } = await visit({
      ...showing(target(["cancel"])),
      cancel: () => refusal("conflict", 409),
    });
    click(byId(host, "action-cancel") as HTMLElement);
    await settle();
    click(byId(host, "action-cancel") as HTMLElement);
    await settle();
    const [first, second] = callsTo(stub, "POST", "/cancel");
    expect(keyOf(first)).toMatch(UUID_V7);
    expect(keyOf(second)).toMatch(UUID_V7);
    expect(keyOf(first)).not.toBe(keyOf(second));
  });

  it.each<[string, () => Response, RegExp]>([
    ["a state that moved on", () => refusal("conflict", 409), /changed while you were looking/],
    ["a refused role", () => refusal("forbidden", 403), /Only the author of the post, an admin or the owner/],
    ["a failure", () => refusal("internal_error", 500), /We could not do that/],
  ])("says what happened for %s and keeps the button", async (_name, answer, words) => {
    const { host } = await visit({ ...showing(target(["cancel"])), cancel: answer });
    click(byId(host, "action-cancel") as HTMLElement);
    await settle();
    expect(byId(host, "post-refusal")?.textContent).toMatch(words);
    expect(byId(host, "post-refusal")?.textContent).toContain("req-42");
    expect(host.textContent).not.toContain("words the user must never see");
    expect(byId(host, "action-cancel")).not.toBeNull();
  });
});

describe("Unschedule and the copy", () => {
  it("unschedules this target with a fresh key and reads the post again", async () => {
    const { host, stub } = await visit({
      ...showing(target(["unschedule"])),
      unschedule: () => json({ data: { post_id: postId(1), variant_ids: [variantId(1)] } }),
    });
    click(byId(host, "action-unschedule") as HTMLElement);
    await settle();
    expect(bodyOf(stub, "POST", "/unschedule")).toEqual({ variant_ids: [variantId(1)] });
    expect(keyOf(callsTo(stub, "POST", "/unschedule")[0])).toMatch(UUID_V7);
    expect(callsTo(stub, "GET", postId(1)).length).toBeGreaterThan(1);
  });
});

describe("releasing a post the client holds", () => {
  it("releases a post the client holds with a fresh key and reads the post again", async () => {
    const { host, stub } = await visit({
      ...showing(target(["release"], { hold_reason: "held_client", operation: null })),
      release: () => json({ data: { post_id: postId(1), variant_ids: [variantId(1)] } }),
    });
    expect(byId(host, "target-word")?.textContent).toBe("On hold by the client");
    expect(byId(host, "target-hold")?.textContent).toContain("not sent until someone releases it");
    click(byId(host, "action-release") as HTMLElement);
    await settle();
    expect(bodyOf(stub, "POST", "/release")).toEqual({});
    expect(keyOf(callsTo(stub, "POST", "/release")[0])).toMatch(UUID_V7);
    expect(callsTo(stub, "GET", postId(1)).length).toBeGreaterThan(1);
  });

  it("says a released post that waits for approval goes out only once approved", async () => {
    const waits = { hold_reason: "held_client", schedule_state: "needs_approval", operation: null };
    const { host } = await visit({
      ...showing(target(["release"], waits)),
      release: () => json({ data: { post_id: postId(1), variant_ids: [variantId(1)] } }),
    });
    click(byId(host, "action-release") as HTMLElement);
    await settle();
    expect(host.textContent).toContain("The post goes out at its time once it is approved");
  });

  it("says a released post that nobody can approve will not go out", async () => {
    const waits = { hold_reason: "held_client", schedule_state: "needs_approval", operation: null };
    const { host } = await visit({
      postDetail: () =>
        detailAnswer([target(["release"], waits)], {
          status: "in_review",
          approval_notice: { kind: "no_approver", request_id: postId(7), note: null },
        }),
      release: () => json({ data: { post_id: postId(1), variant_ids: [variantId(1)] } }),
    });
    click(byId(host, "action-release") as HTMLElement);
    await settle();
    expect(byId(host, "post-result")?.textContent).toContain("It will not go out.");
    expect(host.textContent).not.toContain("once it is approved");
  });

  it.each([
    ["held_has_changes", "Schedule it again"],
    ["pick_new_time", "This post needs a new time before it can go out"],
    ["not_waiting", "Look at it again to see how it is now."],
  ])("a release refused with %s says what to do", async (reason, words) => {
    const { host } = await visit({
      ...showing(target(["release"], { hold_reason: "held_client", operation: null })),
      release: () => refusal("conflict", 409, { reason }),
    });
    click(byId(host, "action-release") as HTMLElement);
    await settle();
    expect(byId(host, "post-refusal")?.textContent).toContain(words);
  });
});

describe("the copy of a post", () => {
  it("asks the server for the copy with a key and opens its composer, carrying the channels it left out", async () => {
    const dropped = ["0190a000-0000-7000-8000-0000000000d2"];
    const { host, stub, router } = await visit({
      ...showing(target(["duplicate"])),
      postDuplicate: () => json({ data: { id: postId(9), version_id: VERSION, dropped } }, 201),
    });
    click(byId(host, "action-duplicate") as HTMLElement);
    await settle();
    expect(bodyOf(stub, "POST", "/duplicate")).toEqual({});
    expect(keyOf(callsTo(stub, "POST", "/duplicate")[0])).toMatch(UUID_V7);
    expect(callsTo(stub, "GET", "/versions/")).toHaveLength(0);
    expect(router.state.location.pathname).toBe(`/w/${POST_WS}/posts/${postId(9)}/edit`);
    expect(router.state.location.state).toEqual({ dropped });
  });

  it("names a refused copy and stays on the post", async () => {
    const { host, router } = await visit({
      ...showing(target(["duplicate"])),
      postDuplicate: () => refusal("unprocessable_content", 422),
    });
    click(byId(host, "action-duplicate") as HTMLElement);
    await settle();
    expect(byId(host, "post-refusal")).not.toBeNull();
    expect(router.state.location.pathname).toBe(PATH);
  });
});
