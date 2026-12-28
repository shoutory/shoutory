import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { click, closeApp, json, openApp, refusal, roleOf, settle } from "../../../test/support/app";
import {
  allById,
  byId,
  CH,
  type ComposerApi,
  callsOf,
  field,
  stubComposerApi,
  typeInto,
} from "../../../test/support/composer-api";

afterEach(closeApp);

const IDEA = { id: "i1", title: "Launch day", body_preview: "Tell everyone", status: "open", version: 1 };
const DONE = { ...IDEA, id: "i2", title: "Old idea", status: "converted" };
const page = (rows: unknown[]) => json({ data: rows, meta: { next_cursor: null } });

async function open(
  rows: unknown[],
  answer: ComposerApi["answer"] = () => undefined,
  role = "owner",
  locale: "en" | "ar" = "en",
) {
  const stub = stubComposerApi({
    workspaces: roleOf(role),
    answer: (call) =>
      answer(call) ?? (call.method === "GET" && call.path === "ideas" ? page(rows) : undefined),
  });
  const opened = await openApp("/w/w1/ideas", locale);
  await settle();
  return { stub, ...opened };
}

describe("the states of the ideas screen", () => {
  it("first use says what an idea is and offers the one action to a member who may edit", async () => {
    await open([]);
    expect(byId("ideas-heading")?.textContent).toBe("Ideas");
    expect(document.querySelector("[data-kind='first-use']")?.textContent).toContain("No ideas yet");
    expect(byId("ideas-add")).not.toBeNull();
  });

  it("a viewer reads the ideas and finds each change unavailable, with the reason", async () => {
    await open([IDEA], undefined, "viewer");
    expect(allById("idea")).toHaveLength(1);
    expect(byId("idea-edit")?.getAttribute("aria-disabled")).toBe("true");
    expect(document.body.textContent).toContain("You can read ideas but cannot change them.");
  });

  it("an idea made into a draft says so", async () => {
    await open([IDEA, DONE]);
    expect(allById("idea-converted")).toHaveLength(1);
  });

  it("a list that cannot be loaded is an error panel with a retry, not an empty screen", async () => {
    await open([], (call) =>
      call.method === "GET" && call.path === "ideas" ? refusal("internal_error", 500) : undefined,
    );
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("We could not load the ideas");
    expect(byId("ideas-add")).toBeNull();
  });
});

describe("the search of the ideas", () => {
  it.each(["en", "ar"] as const)(
    "sends the words, keeps the list busy until the server answers, and says when nothing matches, in %s",
    async (language) => {
      let release: (response: Response) => void = () => undefined;
      const { stub } = await open(
        [IDEA],
        (call) =>
          call.method === "GET" && call.path === "ideas" && call.query.get("q") !== null
            ? new Promise<Response>((resolve) => (release = resolve))
            : undefined,
        "owner",
        language,
      );
      typeInto(field("ideas-search"), "أحمد");
      await click(byId("ideas-search-submit") as HTMLElement);
      await settle();
      expect(byId("ideas-search-results")?.getAttribute("aria-busy")).toBe("true");
      expect(allById("idea")).toHaveLength(1);
      await act(async () => release(page([])));
      await settle();
      expect(byId("ideas-search-results")?.getAttribute("aria-busy")).toBe("false");
      expect(byId("ideas-search-empty")).not.toBeNull();
      expect(byId("ideas-add")).not.toBeNull();
      expect(callsOf(stub, "GET", "ideas?").some((call) => call !== undefined)).toBe(true);
    },
  );
});

describe("a failed search of the ideas", () => {
  it("keeps the search field and the words, and asks again on retry", async () => {
    let failing = false;
    await open([IDEA], (call) =>
      call.method === "GET" && call.path === "ideas" && failing
        ? refusal("service_unavailable", 503)
        : undefined,
    );
    failing = true;
    typeInto(field("ideas-search"), "launch");
    await click(byId("ideas-search-submit") as HTMLElement);
    await settle();
    expect(byId("ideas-search-results")?.querySelector("[role=alert]")).not.toBeNull();
    failing = false;
    await click(document.querySelector<HTMLElement>("[role=alert] button") as HTMLElement);
    await settle();
    expect(field("ideas-search").value).toBe("launch");
    expect(allById("idea")).toHaveLength(1);
  });
});

describe("adding, changing and deleting", () => {
  it("adds an idea with a key, then lists the list again", async () => {
    let rows: unknown[] = [];
    const { stub } = await open([], (call) => {
      if (call.method === "POST" && call.path === "ideas") {
        rows = [IDEA];
        return json({ data: { id: "i1" } }, 201);
      }
      return call.method === "GET" && call.path === "ideas" ? page(rows) : undefined;
    });
    await click(byId("ideas-add") as HTMLElement);
    await settle();
    typeInto(byId("ideas-title") as HTMLInputElement, "Launch day");
    typeInto(field("ideas-body"), "Tell everyone");
    await settle();
    await click(byId("ideas-save") as HTMLElement);
    await settle();
    const [call] = callsOf(stub, "POST", "/ideas");
    expect(call?.body).toEqual({ title: "Launch day", body: "Tell everyone" });
    expect(call?.headers["Idempotency-Key"]).toBeTruthy();
    expect(allById("idea")).toHaveLength(1);
  });

  it("says an idea whose answer is lost may have been saved, and reads the list again", async () => {
    let rows: unknown[] = [];
    await open([], (call) => {
      if (call.method === "POST" && call.path === "ideas") {
        rows = [IDEA];
        return refusal("internal_error", 500);
      }
      return call.method === "GET" && call.path === "ideas" ? page(rows) : undefined;
    });
    await click(byId("ideas-add") as HTMLElement);
    await settle();
    typeInto(byId("ideas-title") as HTMLInputElement, "Launch day");
    await settle();
    await click(byId("ideas-save") as HTMLElement);
    await settle();
    expect(document.body.textContent).toContain("The idea may have been saved");
    expect(document.body.textContent).toContain("Check the list before you save it again.");
    expect(allById("idea")).toHaveLength(1);
  });
});

describe("changing and deleting an idea", () => {
  it("holds the notes of an idea until they are read", async () => {
    await open([IDEA], (call) =>
      call.method === "GET" && call.path === "ideas/i1" ? new Promise<Response>(() => undefined) : undefined,
    );
    await click(byId("idea-edit") as HTMLElement);
    await settle();
    expect(field("ideas-body").readOnly).toBe(true);
  });

  it("a change names the version it was made against, and a stale one is said to be someone else's change", async () => {
    await open([IDEA], (call) => {
      if (call.method === "GET" && call.path === "ideas/i1") {
        return json({ data: { id: "i1", title: "Launch day", body: "Tell everyone, in full", version: 1 } });
      }
      if (call.method === "PUT") return refusal("conflict", 409, { reason: "version_changed" });
      return undefined;
    });
    await click(byId("idea-edit") as HTMLElement);
    await settle();
    expect(field("ideas-body").value).toBe("Tell everyone, in full");
    await click(byId("ideas-save") as HTMLElement);
    await settle();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      "Someone changed this idea first",
    );
  });

  it("deleting says first that the drafts made from the idea stay", async () => {
    const { stub } = await open([IDEA], (call) =>
      call.method === "DELETE" ? json({ data: { id: "i1" } }) : undefined,
    );
    await click(byId("idea-delete") as HTMLElement);
    await settle();
    expect(byId("ideas-delete-impact")?.textContent).toContain("Drafts already made from it stay");
    await click(byId("ideas-delete-confirm") as HTMLElement);
    await settle();
    expect(callsOf(stub, "DELETE", "/ideas/i1")).toHaveLength(1);
  });
});

describe("making a draft", () => {
  const pickChannel = async (id: string) => {
    const row = allById("ideas-channel").find((label) => label.querySelector("input")?.value === id);
    await click(row as HTMLElement);
    await settle();
  };

  it("needs a channel, sends the ones picked with a key, and opens the draft", async () => {
    const { stub, router } = await open([IDEA], (call) =>
      call.method === "POST" && call.path === "ideas/i1/convert"
        ? json({ data: { id: "p9", version_id: "v9", dropped: [] } }, 201)
        : undefined,
    );
    await click(byId("idea-convert") as HTMLElement);
    await settle();
    expect(byId("ideas-convert-confirm")?.getAttribute("aria-disabled")).toBe("true");
    await pickChannel(CH.short);
    await pickChannel(CH.thread);
    await click(byId("ideas-convert-confirm") as HTMLElement);
    await settle();
    const [call] = callsOf(stub, "POST", "/ideas/i1/convert");
    expect(call?.body).toEqual({ channel_ids: [CH.short, CH.thread] });
    expect(call?.headers["Idempotency-Key"]).toBeTruthy();
    expect(router.state.location.pathname).toBe("/w/w1/posts/p9/edit");
  });

  it("a channel list that cannot be loaded is an error with a retry, never 'connect a channel'", async () => {
    await open([IDEA], (call) =>
      call.method === "GET" && call.path === "channels" ? refusal("internal_error", 500) : undefined,
    );
    await click(byId("idea-convert") as HTMLElement);
    await settle();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("We could not load the channels");
    expect(byId("ideas-no-channels")).toBeNull();
  });

  it("says why no draft was made when none of the channels can be reached, and stays open", async () => {
    const { router } = await open([IDEA], (call) =>
      call.method === "POST" && call.path === "ideas/i1/convert"
        ? refusal("unprocessable_content", 422, { reason: "no_channel_left" })
        : undefined,
    );
    await click(byId("idea-convert") as HTMLElement);
    await settle();
    await pickChannel(CH.short);
    await click(byId("ideas-convert-confirm") as HTMLElement);
    await settle();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      "None of the channels you picked can be reached",
    );
    expect(router.state.location.pathname).toBe("/w/w1/ideas");
  });
});

describe("a change to an idea whose answer is lost", () => {
  it.each([
    ["turned into a draft", "idea-convert", "ideas-convert-confirm"],
    ["deleted", "idea-delete", "ideas-delete-confirm"],
  ])("says it could not confirm an idea %s, and reads the list again", async (_name, ask, confirm) => {
    const { stub } = await open([IDEA], (call) =>
      call.method === "GET" ? undefined : refusal("internal_error", 500),
    );
    await click(byId(ask) as HTMLElement);
    await settle();
    const channel = allById("ideas-channel")[0];
    if (channel) await click(channel);
    await settle();
    const reads = () => callsOf(stub, "GET", "/ideas").length;
    const before = reads();
    await click(byId(confirm) as HTMLElement);
    await settle();
    expect(document.body.textContent).toContain("We could not confirm whether this was done");
    expect(document.body.textContent).not.toContain("We could not make this change");
    expect(reads()).toBe(before + 1);
  });
});

describe("the ideas screen in Arabic", () => {
  it("is named in Arabic", async () => {
    await open([IDEA], undefined, "owner", "ar");
    expect(byId("ideas-heading")?.textContent).toBe("الأفكار");
  });
});
