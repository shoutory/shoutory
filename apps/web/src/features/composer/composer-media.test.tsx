import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import {
  byText,
  click,
  closeApp,
  json,
  mediaPage,
  mediaRow,
  openApp,
  refusal,
  settle,
} from "../../../test/support/app";
import {
  allById,
  byId,
  type Call,
  CH,
  callsOf,
  detailOf,
  POST,
  stubComposerApi,
  typeInto,
  variantRow,
} from "../../../test/support/composer-api";
import { choose, until } from "../../../test/support/files";

afterEach(closeApp);

const ID_1 = "0190a000-0000-7000-8000-0000000000f1";
const ID_2 = "0190a000-0000-7000-8000-0000000000f2";
const ID_3 = "0190a000-0000-7000-8000-0000000000f3";
const ref = (id: string, position: number) => ({ position, media_id: id, alt_text: null, crop: null });
const rows = [mediaRow({ id: ID_1 }), mediaRow({ id: ID_2, file_name: "second.png" })];

interface Setup {
  media?: ReturnType<typeof ref>[];
  fit?: () => Response;
  answer?: (call: Call) => Response | Promise<Response> | undefined;
  mediaList?: (query: URLSearchParams) => Response;
}

async function open(setup: Setup = {}) {
  const stub = stubComposerApi({
    mediaList: setup.mediaList ?? (() => mediaPage(rows)),
    medium: () => json({ data: { ...mediaRow({ id: ID_1 }), post_count: 0 } }),
    mediaFit: () => setup.fit?.() ?? mediaPage([]),
    answer: (call) => {
      if (call.method === "GET" && call.path === `posts/${POST}`) {
        return detailOf([variantRow(CH.short, "Words", { media: setup.media ?? [] })]);
      }
      return setup.answer?.(call);
    },
  });
  const opened = await openApp(`/w/w1/posts/${POST}/edit`);
  await settle();
  return { stub, ...opened };
}

const tabOf = async (at: number) => {
  await click(allById("tab-channel")[at] as HTMLElement);
  await settle();
};
const chooseFromLibrary = async (at = 0) => {
  await click(byId("media-add-library") as HTMLElement);
  await settle();
  await click(allById("library-add")[at] as HTMLElement);
  await settle();
};

describe("files from the library", () => {
  it("keeps the files listed through a failed read of more and through a second one", async () => {
    await open({
      mediaList: (query) =>
        query.has("cursor") ? refusal("service_unavailable", 503) : mediaPage(rows, "more"),
    });
    await click(byId("media-add-library") as HTMLElement);
    await settle();
    const seen: number[][] = [];
    for (const label of ["Show more", "Retry"]) {
      await click(byText(byId("library-dialog") as HTMLElement, "button", label));
      await settle();
      seen.push([
        allById("library-add").length,
        byId("library-dialog")?.querySelectorAll("[data-error-panel]").length ?? 0,
      ]);
    }
    expect(seen).toEqual([
      [2, 1],
      [2, 1],
    ]);
  });

  it("adds a file to the base, shows its name and state, and the type follows it", async () => {
    await open();
    await chooseFromLibrary();
    expect(byId("media-item")?.textContent).toContain("photo.png");
    expect(byId("media-state")?.textContent).toBe("Ready");
    await tabOf(0);
    expect(byId("variant-post-type")?.textContent).toContain("One image");
    expect(byId("variant-badge")?.dataset.overridden).toBe("false");
  });

  it("a file in a channel tab is that channel's own until it goes back to the base", async () => {
    await open({ media: [ref(ID_1, 0)] });
    await tabOf(0);
    await chooseFromLibrary(1);
    expect(allById("media-item")).toHaveLength(2);
    await click(byId("media-reset") as HTMLElement);
    await settle();
    expect(allById("media-item")).toHaveLength(1);
    expect(byId("media-reset")).toBeNull();
  });

  it("alt text is kept with its file", async () => {
    await open({ media: [ref(ID_1, 0)] });
    const alt = document.querySelector<HTMLInputElement>('[data-testid="media-alt"]') as HTMLInputElement;
    typeInto(alt, "A red door");
    await settle();
    expect((document.querySelector('[data-testid="media-alt"]') as HTMLInputElement).value).toBe(
      "A red door",
    );
  });
});

describe("the default alt text of a file", () => {
  const altField = () => document.querySelector<HTMLInputElement>('[data-testid="media-alt"]');

  it("is copied onto the post when the file is added, and stays editable for that post", async () => {
    const { stub } = await open({
      answer: (call) =>
        call.method === "GET" && call.path === "media"
          ? mediaPage([mediaRow({ id: ID_1, alt_text: "A red door" })])
          : undefined,
    });
    await chooseFromLibrary();
    expect(altField()?.value).toBe("A red door");

    typeInto(altField() as HTMLInputElement, "A red door at night");
    await settle();
    expect(altField()?.value).toBe("A red door at night");
    // The text of this post is its own: the file is not written to.
    const written = stub.mock.calls.filter(
      ([url, init]) => init?.method === "PATCH" && url.includes("/media/"),
    );
    expect(written).toEqual([]);
  });

  it("comes with a file that is uploaded again", async () => {
    await open({
      answer: (call) => {
        if (call.method === "POST" && call.path === "media")
          return json({ data: { id: ID_1, duplicate: true } }, 201);
        if (call.method !== "GET" || call.path !== `media/${ID_1}`) return undefined;
        return json({ data: { ...mediaRow({ id: ID_1, alt_text: "A red door" }), post_count: 0 } });
      },
    });
    await choose(document.body, ["door.png"]);
    await until(() => altField()?.value === "A red door");
    expect(altField()?.value).toBe("A red door");
  });

  it("is left for the server to fill in when the file cannot be read", async () => {
    const { stub } = await open({
      answer: (call) => {
        if (call.method === "POST" && call.path === "media")
          return json({ data: { id: ID_1, duplicate: true } }, 201);
        return call.method === "GET" && call.path === `media/${ID_1}`
          ? refusal("service_unavailable", 503)
          : undefined;
      },
    });
    await choose(document.body, ["door.png"]);
    const saves = () => callsOf(stub, "PATCH", `/posts/${POST}`);
    await until(() => saves().length > 0);
    const [save] = saves();
    const body = save?.body as { draft: { variants: { media: unknown[] }[] } };
    expect(body.draft.variants[0]?.media).toStrictEqual([{ media_id: ID_1, crop: null }]);
  });
});

describe("limits and fit", () => {
  it("a channel that takes two files cannot be given a third from the library", async () => {
    await open({ media: [ref(ID_1, 0), ref(ID_2, 1)] });
    await tabOf(0);
    const add = byId("media-add-library") as HTMLElement;
    expect(add.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(add.getAttribute("aria-describedby") ?? "")?.textContent).toContain(
      "up to 2",
    );
  });

  it("more files than the channel takes is a check that blocks scheduling", async () => {
    await open({ media: [ref(ID_1, 0), ref(ID_2, 1), ref(ID_3, 2)] });
    expect(byId("check-issue")?.textContent).toContain("too many files for Short One");
    expect(byId("schedule-submit")?.getAttribute("aria-disabled")).toBe("true");
  });

  it("says why a file does not fit the channel being edited", async () => {
    const fit = () =>
      json({ data: [{ channel_id: CH.short, ok: false, reason: "too_large" }], meta: { next_cursor: null } });
    await open({ media: [ref(ID_1, 0)], fit });
    await tabOf(0);
    expect(byId("media-fit")?.textContent).toContain("Short One");
    expect(byId("media-fit")?.textContent).toContain("larger than allowed");
  });
});

// The file is hashed by the platform's own digest, which finishes outside the microtask queue, so the test waits for
// the line the upload ends in instead of a fixed number of turns.
async function send(file: File, endsIn: string) {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]') as HTMLInputElement;
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  for (let turn = 0; turn < 500 && byId(endsIn) === null; turn += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

describe("uploading from the composer", () => {
  it("a file the workspace already has says so and is attached once", async () => {
    await open({
      answer: (call) =>
        call.method === "POST" && call.path === "media"
          ? json({ data: { id: ID_1, duplicate: true } }, 201)
          : undefined,
    });
    await send(new File([new Uint8Array([1, 2, 3])], "photo.png", { type: "image/png" }), "upload-duplicate");
    expect(byId("upload-duplicate")?.textContent).toContain("Already in your library");
    expect(allById("media-item")).toHaveLength(1);
  });

  it("a file removed from the post leaves the list of sent files", async () => {
    await open({
      answer: (call) =>
        call.method === "POST" && call.path === "media"
          ? json({ data: { id: ID_1, duplicate: true } }, 201)
          : undefined,
    });
    await send(new File([new Uint8Array([1, 2, 3])], "photo.png", { type: "image/png" }), "media-item");
    await click(byId("media-remove") as HTMLElement);
    await settle();
    expect(byId("upload-entry")).toBeNull();
  });

  it("a HEIC photo says how to send a JPEG instead, and offers no second try", async () => {
    const error = { code: "unprocessable_content", message: "x", requestId: "r" };
    await open({
      answer: (call) =>
        call.method === "POST" && call.path === "media"
          ? json({ error: { ...error, details: { reason: "heic_unsupported" } } }, 422)
          : undefined,
    });
    await send(new File([new Uint8Array([1])], "IMG_1.heic", { type: "image/heic" }), "upload-heic");
    expect(byId("upload-heic")?.textContent).toContain("JPEG");
    expect(byId("upload-retry")).toBeNull();
  });

  it("a refused upload offers to try again and adds nothing", async () => {
    await open({
      answer: (call) =>
        call.method === "POST" && call.path === "media"
          ? json({ error: { code: "service_unavailable", message: "x", requestId: "r" } }, 503)
          : undefined,
    });
    await send(new File([new Uint8Array([1])], "photo.png", { type: "image/png" }), "upload-retry");
    expect(byId("upload-retry")).not.toBeNull();
    expect(allById("media-item")).toHaveLength(0);
  });
});

describe("leaving the composer while a file is being sent", () => {
  it("asks inside the app too, and stays on the page until the person chooses", async () => {
    const { router } = await open({
      answer: (call) =>
        call.method === "POST" && call.path === "media" ? new Promise<Response>(() => undefined) : undefined,
    });
    await send(new File([new Uint8Array([1])], "photo.png", { type: "image/png" }), "upload-entry");
    await act(async () => void router.navigate("/w/w1/calendar"));
    await settle();
    expect(byId("upload-leave-stay")).not.toBeNull();
    expect(router.state.location.pathname).toBe(`/w/w1/posts/${POST}/edit`);
  });
});

describe("a file being sent when another tab is opened", () => {
  it("keeps its line, the warning about leaving and, when refused, its second try", async () => {
    let refuse: () => void = () => undefined;
    const sent = new Promise<Response>((resolve) => {
      refuse = () =>
        resolve(json({ error: { code: "service_unavailable", message: "x", requestId: "r" } }, 503));
    });
    await open({
      answer: (call) => (call.method === "POST" && call.path === "media" ? sent : undefined),
    });
    await send(new File([new Uint8Array([1])], "photo.png", { type: "image/png" }), "upload-entry");
    await click(allById("tab-channel")[0] as HTMLElement);
    await settle();
    expect(byId("upload-entry")?.dataset.status).toBe("uploading");
    const leaving = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(leaving);
    expect(leaving.defaultPrevented).toBe(true);
    await act(async () => refuse());
    await settle();
    expect(byId("upload-retry")).not.toBeNull();
  });
});
