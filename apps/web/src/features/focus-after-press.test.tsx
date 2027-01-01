import { afterEach, describe, expect, it, vi } from "vitest";
import {
  click,
  closeApp,
  json,
  openApp,
  refusal,
  reveal,
  roleOf,
  settle,
  uuidWorkspaces,
} from "../../test/support/app";
import { allById, byId, callsOf, stubComposerApi } from "../../test/support/composer-api";
import { listRow, listTarget, POST_WS, postId, stubPostApi } from "../../test/support/post-api";

afterEach(() => {
  closeApp();
  vi.unstubAllGlobals();
});

// As a keyboard presses: the focus is on the control first, which a scripted click alone does not do.
const press = async (id: string) => {
  const control = await reveal(id);
  control.focus();
  await click(control);
  await settle();
  // Focus moves after a dialog has given it back, over two frames.
  await new Promise((resolve) => setTimeout(resolve, 100));
};
const boxes = () => [...document.querySelectorAll<HTMLInputElement>('[data-testid="post-choose"] input')];
const focused = () => document.activeElement as HTMLElement;
const heldBy = (id: string) => (byId(id) as HTMLElement).contains(focused());

const LOST = () => refusal("internal_error", 500);

// The posts list with its first post chosen; `bulk` answers the calls of the bar.
async function chosenPost(bulk: (action: string) => Response) {
  // Drafts: bulk Delete is off for what has gone out.
  const targets = [listTarget({ published_at: null, operation_state: null })];
  const rows = [listRow(1, { targets }), listRow(2, { targets })];
  stubPostApi({
    workspaces: uuidWorkspaces(),
    postList: () => json({ data: rows, meta: { next_cursor: null } }),
  });
  const inner = globalThis.fetch;
  vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
    const action = /\/post-bulk\/(\w+)$/.exec(path)?.[1];
    return action === undefined ? inner(path, init) : Promise.resolve(bulk(action));
  });
  await openApp(`/w/${POST_WS}/posts`);
  await settle();
  await click(boxes()[0] as HTMLInputElement);
}
const done = () => json({ data: { rows: [{ post_id: postId(1), outcome: "done" }] } });
const undone = async (undo: () => Response) => {
  await chosenPost((action) => (action === "undo" ? undo() : done()));
  await press("bulk-delete");
  await press("bulk-delete-confirm");
  await press("bulk-undo");
};

const IDEA = { id: "i1", title: "Launch day", body_preview: "Tell everyone", status: "open", version: 1 };
const NEXT = { ...IDEA, id: "i2", title: "The day after" };

async function deletedIdea(answer: () => Response) {
  let rows = [IDEA, NEXT];
  const stub = stubComposerApi({
    workspaces: roleOf("owner"),
    answer: (call) => {
      if (call.method === "DELETE") return answer();
      return call.path === "ideas" ? json({ data: rows, meta: { next_cursor: null } }) : undefined;
    },
  });
  await openApp("/w/w1/ideas");
  await settle();
  rows = [NEXT];
  await press("idea-delete");
  await press("ideas-delete-confirm");
  expect(callsOf(stub, "DELETE", "/ideas/i1")).toHaveLength(1);
}

describe("the keyboard after a press that takes its own control or row away", () => {
  it.each([
    ["bulk Undo", () => undone(done), () => heldBy("bulk-answer")],
    ["bulk Undo whose answer is lost", () => undone(LOST), () => heldBy("bulk-answer")],
    [
      "Clear the choice",
      async () => {
        await chosenPost(done);
        await press("bulk-clear");
      },
      () => focused() === boxes()[0],
    ],
    [
      "deleting an idea",
      () => deletedIdea(() => json({ data: { id: "i1" } })),
      () => (allById("idea")[0] as HTMLElement).contains(focused()),
    ],
    [
      "deleting an idea whose answer is lost",
      () => deletedIdea(LOST),
      () => document.querySelector('[role="alert"]')?.contains(focused()) === true,
    ],
  ])("is on the answer or the next row after %s", async (_what, act, there) => {
    await act();
    expect(focused()).not.toBe(document.body);
    expect(there()).toBe(true);
  });
});
