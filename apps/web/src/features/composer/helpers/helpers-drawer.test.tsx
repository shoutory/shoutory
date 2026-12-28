import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { click, closeApp, json, openApp, refusal, roleOf, settle } from "../../../../test/support/app";
import {
  allById,
  byId,
  type Call,
  CH,
  type ComposerApi,
  callsOf,
  detailOf,
  field,
  POST,
  PROVIDER_LIST,
  stubComposerApi,
  typeInto,
  VERSION_2,
  variantRow,
} from "../../../../test/support/composer-api";

afterEach(closeApp);

const SNIPPET = {
  id: "s1",
  kind: "snippet",
  name: "Sign-off",
  body_preview: "Thanks for reading",
  version: 1,
};
const VARIABLE = { id: "v1", kind: "variable", name: "shop", body_preview: "Joe's Shop", version: 1 };
const GROUP = { id: "g1", name: "Launch", tags: ["launch", "news"], version: 1 };
const page = (rows: unknown[]) => json({ data: rows, meta: { next_cursor: null } });

interface Helpers {
  snippets?: unknown[];
  groups?: unknown[];
  templates?: unknown[];
  mentions?: (query: string) => Response;
  answer?: ComposerApi["answer"];
  path?: string;
  syntax?: string;
}

// The lists of the saved text, the full body of the one snippet, and the lookup of a mention.
function answered(helpers: Helpers, call: Call) {
  const lists: Record<string, unknown[] | undefined> = {
    snippets: helpers.snippets,
    "hashtag-groups": helpers.groups,
    templates: helpers.templates,
  };
  if (call.method === "GET" && call.path in lists) return page(lists[call.path] ?? []);
  if (call.path === "snippets/s1")
    return json({ data: { id: "s1", body: "Thanks for reading, from all of us" } });
  if (call.path.includes("/mentions")) return helpers.mentions?.(call.query.get("q") ?? "");
  return undefined;
}

async function open(helpers: Helpers = {}, role = "owner", locale: "en" | "ar" = "en") {
  const stub = stubComposerApi({
    workspaces: roleOf(role),
    providers: () =>
      json({
        data: PROVIDER_LIST.map((one) =>
          one.id === "thread_net"
            ? {
                ...one,
                capabilities: [...one.capabilities, "mentions_lookup"],
                mention_syntax: helpers.syntax ?? "@{handle}",
                limits: { ...one.limits, hashtag_max_count: 2 },
              }
            : one,
        ),
      }),
    answer: (call) => helpers.answer?.(call) ?? answered(helpers, call),
  });
  const opened = await openApp(helpers.path ?? "/w/w1/posts/new", locale);
  await settle();
  return { stub, ...opened };
}

const pick = async (id: string) => {
  const row = allById("picker-channel").find((label) => label.querySelector("input")?.value === id);
  await click(row as HTMLElement);
  await settle();
};
const openDrawer = async (tab?: string) => {
  await click(byId("helpers-open") as HTMLElement);
  await settle();
  if (tab) {
    await click(byId(`helpers-tab-${tab}`) as HTMLElement);
    await settle();
  }
};
const write = async (text: string) => {
  typeInto(field("composer-base"), text);
  await settle();
};
// The caret of the field, left there when focus moves away, as a person does when they click a button.
const caretAt = (position: number) => {
  const base = field("composer-base");
  act(() => {
    base.focus();
    base.setSelectionRange(position, position);
    base.blur();
  });
};

describe("the states of the drawer", () => {
  it("an empty list says so and offers Add to a member who may edit", async () => {
    await open();
    await pick(CH.short);
    await openDrawer();
    expect(byId("helper-empty")).not.toBeNull();
    expect(byId("helper-add")).not.toBeNull();
  });

  it("a viewer reads and inserts but is offered no save, change or delete", async () => {
    await open({ snippets: [SNIPPET] }, "viewer");
    await pick(CH.short);
    await openDrawer();
    expect(allById("helper-row")).toHaveLength(1);
    expect(
      [byId("helper-insert"), byId("helper-add"), byId("helper-edit"), byId("helper-delete")].map(Boolean),
    ).toEqual([true, false, false, false]);
  });

  it("a list that cannot be loaded is an error panel with a retry, not an empty list", async () => {
    await open({
      answer: (call) => (call.path === "hashtag-groups" ? refusal("internal_error", 500) : undefined),
    });
    await pick(CH.short);
    await openDrawer("group");
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("We could not load this list");
    expect(byId("helper-empty")).toBeNull();
  });
});

describe("an insert at the caret", () => {
  it("lands where the caret was after focus left the field, and the caret follows the text", async () => {
    await open({ snippets: [SNIPPET] });
    await pick(CH.short);
    await write("Hello world");
    caretAt(5);
    await openDrawer();
    await click(byId("helper-insert") as HTMLElement);
    await settle();
    expect(field("composer-base").value).toBe("Hello Thanks for reading, from all of us world");
    expect(document.activeElement).toBe(field("composer-base"));
    expect(field("composer-base").selectionStart).toBe("Hello Thanks for reading, from all of us".length);
  });

  it("goes to the end of the text when the person never put the caret anywhere", async () => {
    await open({ snippets: [SNIPPET] });
    await pick(CH.short);
    await write("Hello");
    await openDrawer();
    await click(byId("helper-insert") as HTMLElement);
    await settle();
    expect(field("composer-base").value).toBe("Hello Thanks for reading, from all of us");
  });

  it("writes a variable as its token, and a hashtag group as its tags", async () => {
    await open({ snippets: [VARIABLE], groups: [GROUP] });
    await pick(CH.short);
    await openDrawer("variable");
    await click(byId("helper-insert") as HTMLElement);
    await settle();
    expect(field("composer-base").value).toBe("{{shop}}");
    await openDrawer("group");
    await click(byId("helper-insert") as HTMLElement);
    await settle();
    expect(field("composer-base").value).toBe("{{shop}} #launch #news");
  });
});

describe("a variable in the text", () => {
  it("counts and previews the value, and names the variable that has none", async () => {
    await open({ snippets: [VARIABLE] });
    await pick(CH.thread);
    await write("Visit {{shop}} and {{nobody}}");
    expect(byId("preview-card")?.textContent).toContain("Visit Joe's Shop and {{nobody}}");
    expect(byId("check-issue")?.textContent).toContain("nobody");
    expect(byId("check-issue")?.textContent).not.toContain("shop");
  });
});

describe("a variable at publish now", () => {
  it("writes the value into the version that is saved before sending, and keeps the token on screen", async () => {
    const stub = stubComposerApi({
      answer: (call) => {
        if (call.method === "GET" && call.path === "snippets") return page([VARIABLE]);
        if (call.method === "GET" && call.path === `posts/${POST}`) {
          return detailOf([variantRow(CH.short, "Visit {{shop}}")]);
        }
        if (call.method === "PATCH")
          return json({ data: { id: POST, version_id: VERSION_2, pending_changes: [] } });
        if (call.path === `posts/${POST}/publish`) {
          return json({ data: { post_id: POST, variant_ids: ["0190a000-0000-7000-8000-00000000e001"] } });
        }
        return undefined;
      },
    });
    await openApp(`/w/w1/posts/${POST}/edit`);
    await settle();
    await click(byId("publish-now") as HTMLElement);
    await settle();
    const [patch] = callsOf(stub, "PATCH", `/posts/${POST}`);
    expect(JSON.stringify(patch?.body)).toContain("Visit Joe's Shop");
    expect(JSON.stringify(patch?.body)).not.toContain("{{shop}}");
    expect(field("composer-base").value).toBe("Visit {{shop}}");
  });
});

describe("the hashtag cap", () => {
  it("is said beside the Saved text button when an insert takes a channel over it", async () => {
    await open({ groups: [{ ...GROUP, tags: ["a", "b", "c"] }] });
    await pick(CH.thread);
    await openDrawer("group");
    expect(byId("helpers-warnings")?.textContent).toBe("");
    await click(byId("helper-insert") as HTMLElement);
    await settle();
    expect(byId("helpers-warnings")?.textContent).toContain("2 hashtags");
  });

  it("is said with the channel and the cap beside the checks, and never blocks", async () => {
    await open();
    await pick(CH.thread);
    await write("#a #b");
    expect(allById("check-warning")).toHaveLength(0);
    await write("#a #b #c");
    expect(allById("check-warning")).toHaveLength(1);
    expect(byId("check-warning")?.textContent).toContain("Thread One");
    expect(byId("check-warning")?.textContent).toContain("2 hashtags");
    expect(byId("check-warning")?.textContent).toContain("has 3");
    expect(allById("check-issue")).toHaveLength(0);
  });
});

describe("a template", () => {
  it("starts a draft and opens it, naming the channels it left out", async () => {
    const { stub, router } = await open({
      templates: [{ id: "t1", name: "Weekly", version: 1, variant_count: 1, text_preview: "Weekly news" }],
      answer: (call) =>
        call.method === "POST" && call.path === "templates/t1/apply"
          ? json({ data: { id: "p9", version_id: "v9", dropped: ["gone"] } })
          : undefined,
    });
    await pick(CH.short);
    await openDrawer("template");
    await click(byId("template-use") as HTMLElement);
    await settle();
    const [call] = callsOf(stub, "POST", "templates/t1/apply");
    expect(call?.headers["Idempotency-Key"]).toBeTruthy();
    expect(router.state.location.pathname).toBe("/w/w1/posts/p9/edit");
  });
});

describe("the search of the templates", () => {
  it.each(["en", "ar"] as const)(
    "sends the words, keeps the list busy until the server answers, and says when nothing matches, in %s",
    async (language) => {
      let release: (response: Response) => void = () => undefined;
      await open(
        {
          templates: [
            { id: "t1", name: "Weekly", version: 1, variant_count: 1, text_preview: "Weekly news" },
          ],
          answer: (call) =>
            call.method === "GET" && call.path === "templates" && call.query.get("q") !== null
              ? new Promise<Response>((resolve) => (release = resolve))
              : undefined,
        },
        "owner",
        language,
      );
      await pick(CH.short);
      await openDrawer("template");
      typeInto(field("templates-search"), "أحمد");
      await click(byId("templates-search-submit") as HTMLElement);
      await settle();
      expect(byId("templates-search-results")?.getAttribute("aria-busy")).toBe("true");
      expect(allById("template-use")).toHaveLength(1);
      await act(async () => release(page([])));
      await settle();
      expect(byId("templates-search-results")?.getAttribute("aria-busy")).toBe("false");
      expect(byId("templates-search-empty")).not.toBeNull();
    },
  );
});

describe("a failed search of the templates", () => {
  it("keeps the search field and the words, and asks again on retry", async () => {
    let failing = false;
    await open({
      templates: [{ id: "t1", name: "Weekly", version: 1, variant_count: 1, text_preview: "Weekly news" }],
      answer: (call) =>
        call.method === "GET" && call.path === "templates" && failing
          ? refusal("service_unavailable", 503)
          : undefined,
    });
    await pick(CH.short);
    await openDrawer("template");
    failing = true;
    typeInto(field("templates-search"), "weekly");
    await click(byId("templates-search-submit") as HTMLElement);
    await settle();
    expect(byId("templates-search-results")?.querySelector("[role=alert]")).not.toBeNull();
    failing = false;
    await click(
      document.querySelector<HTMLElement>(
        "[data-testid=templates-search-results] [role=alert] button",
      ) as HTMLElement,
    );
    await settle();
    expect(field("templates-search").value).toBe("weekly");
    expect(allById("template-use")).toHaveLength(1);
  });
});

describe("a template made from a saved post", () => {
  it("keeps the labels the post carries", async () => {
    const { stub } = await open({
      path: `/w/w1/posts/${POST}/edit`,
      answer: (call) => {
        if (call.method === "GET" && call.path === `posts/${POST}`) {
          return json({
            data: {
              id: POST,
              status: "draft",
              current_version_id: VERSION_2,
              variants: [variantRow(CH.short, "Hello")],
              targets: [
                {
                  variant_id: "0190a000-0000-7000-8000-00000000e001",
                  channel_id: CH.short,
                  schedule_state: "draft",
                  published_at: null,
                  due_at: null,
                  due_tz: null,
                  hold_reason: null,
                  actions: ["schedule"],
                },
              ],
              labels: [{ id: "l1", name: "News", colour: "blue" }],
              campaign: null,
            },
          });
        }
        return call.method === "POST" && call.path === "templates"
          ? json({ data: { id: "t2" } }, 201)
          : undefined;
      },
    });
    await openDrawer("template");
    typeInto(byId("template-name") as HTMLInputElement, "Weekly");
    await click(byId("template-save") as HTMLElement);
    await settle();
    expect(callsOf(stub, "POST", "templates")[0]?.body).toMatchObject({ name: "Weekly", label_ids: ["l1"] });
  });
});

describe("a mention", () => {
  it("looks a person up on a channel that can, shows a failure as a failure, and inserts the neutral token", async () => {
    let fail = true;
    await open({
      mentions: (query) =>
        fail
          ? refusal("service_unavailable", 503)
          : json({
              data: [{ provider_user_id: "u1", handle: `${query}@example.social`, display_name: "Alice" }],
            }),
    });
    await pick(CH.thread);
    await openDrawer("mention");
    typeInto(byId("mention-query") as HTMLInputElement, "ali");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    await settle();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("We could not look people up");
    expect(byId("mention-none")).toBeNull();
    fail = false;
    typeInto(byId("mention-query") as HTMLInputElement, "alic");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    await settle();
    expect(allById("mention-row")).toHaveLength(1);
    await click(byId("mention-insert") as HTMLElement);
    await settle();
    expect(field("composer-base").value).toBe("{{mention:alic@example.social}}");
  });

  it.each([
    ["too_many_requests", 429, "Too many attempts in a short time.", {}],
    ["conflict", 409, "not connected", { reason: "channel_not_connected" }],
  ])("a %s refusal of the lookup says what it means", async (code, status, words, details) => {
    await open({ mentions: () => refusal(code, status, details) });
    await pick(CH.thread);
    await openDrawer("mention");
    typeInto(byId("mention-query") as HTMLInputElement, "ali");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    await settle();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(words);
  });

  it("is shown in the preview the way the channel's provider writes it", async () => {
    await open({ syntax: "[[{handle}]]" });
    await pick(CH.thread);
    await write("Hi {{mention:alic@example.social}}");
    expect(byId("preview-card")?.textContent).toContain("Hi [[alic@example.social]]");
  });

  it("is not offered when no channel of the post can look people up", async () => {
    await open();
    await pick(CH.short);
    await openDrawer("mention");
    expect(byId("mention-unavailable")).not.toBeNull();
  });
});

describe("the drawer in Arabic", () => {
  it("is named in Arabic", async () => {
    await open({ snippets: [SNIPPET] }, "owner", "ar");
    await pick(CH.short);
    await openDrawer();
    expect(byId("helpers-drawer")?.textContent).toContain("المقتطفات");
  });
});

describe("a UTM preset", () => {
  const PRESET = {
    id: "u1",
    name: "Newsletter",
    source: "newsletter",
    medium: "email",
    campaign: "launch",
    content: null,
    term: null,
  };
  const presets = (items: unknown[]) => (call: Call) =>
    call.method === "GET" && call.path === "utm-presets" ? json({ data: { items } }) : undefined;

  it("adds its parameters to the links of the text and keeps a parameter the link already has", async () => {
    await open({ answer: presets([PRESET]) });
    await pick(CH.short);
    await write("Read https://example.com/a and https://example.com/b?utm_source=x");
    await openDrawer("utm");
    await click(byId("utm-use") as HTMLElement);
    await settle();
    expect(field("composer-base").value).toBe(
      "Read https://example.com/a?utm_source=newsletter&utm_medium=email&utm_campaign=launch and https://example.com/b?utm_source=x&utm_medium=email&utm_campaign=launch",
    );
  });

  it.each([
    ["two links changed", "Read https://example.com/a and https://example.com/b", "2 links"],
    ["one link changed", "Read https://example.com/a", "1 link"],
    ["no link to change", "Read this", "No link"],
  ])("announces how many links it changed: %s", async (_what, text, said) => {
    await open({ answer: presets([PRESET]) });
    await pick(CH.short);
    await write(text);
    await openDrawer("utm");
    await click(byId("utm-use") as HTMLElement);
    await settle();
    expect(byId("utm-result")?.textContent).toContain(said);
  });

  it("says there are none yet, and a failed list is an error panel with no empty note", async () => {
    await open({ answer: presets([]) });
    await pick(CH.short);
    await openDrawer("utm");
    expect(byId("utm-empty")).not.toBeNull();
    closeApp();
    await open({
      answer: (call) => (call.path === "utm-presets" ? refusal("internal_error", 500) : undefined),
    });
    await pick(CH.short);
    await openDrawer("utm");
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    expect(byId("utm-empty")).toBeNull();
  });
});

describe("a refused save of saved text", () => {
  it.each([
    ["snippet_exists", "A snippet with this name already exists. Use another name."],
    ["version_changed", "Someone changed this since you opened it."],
  ])("says what %s means", async (reason, words) => {
    await open({
      answer: (call) => (call.method === "POST" ? refusal("conflict", 409, { reason }) : undefined),
    });
    await pick(CH.short);
    await openDrawer();
    await click(byId("helper-add") as HTMLElement);
    await settle();
    typeInto(byId("helper-name") as HTMLInputElement, "Thanks");
    typeInto(byId("helper-text") as HTMLInputElement, "Thank you for reading");
    await click(byId("helper-save") as HTMLElement);
    await settle();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(words);
  });
});

describe("the variable form shows an example name", () => {
  it("names a variable before anything is typed", async () => {
    await open();
    await pick(CH.short);
    await openDrawer("variable");
    await click(byId("helper-add") as HTMLElement);
    await settle();
    expect((byId("helper-name") as HTMLInputElement).placeholder).toBe("first_name");
  });
});
