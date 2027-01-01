import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { click, closeApp, json, openApp, refusal, reveal, roleOf, settle } from "../../../test/support/app";
import { byId, type Call, callsOf, stubComposerApi, typeInto } from "../../../test/support/composer-api";

// The labels screen (M-06): loading, empty first use, failed, a viewer who only reads, offline, the editor with its named
// swatches, and the delete that says how many posts carry the label first. No catalog string is asserted here: the states
// are named by their test ids and roles, and the chip name is asserted in the end-to-end row.
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
  closeApp();
});

const label = (change: Record<string, unknown> = {}) => ({
  id: "label-1",
  name: "Promo",
  colour: "red",
  version: 1,
  post_count: 2,
  ...change,
});

interface Setup {
  labels?: (q: string | null) => Response | Promise<Response>;
  role?: string;
  answer?: (call: Call) => Response | undefined;
}
async function open(setup: Setup = {}, locale: "en" | "ar" = "en") {
  const stub = stubComposerApi({
    ...(setup.role === undefined ? {} : { workspaces: roleOf(setup.role) }),
    answer: (call) => {
      if (call.method === "GET" && call.path === "labels")
        return (setup.labels ?? (() => json({ data: [label()] })))(call.query.get("q"));
      return setup.answer?.(call);
    },
  });
  await openApp("/w/w1/labels", locale);
  await settle();
  return stub;
}
const press = async (id: string) => {
  await click(await reveal(id));
  await settle();
};
const rows = () => document.querySelectorAll('[data-testid="label-row"]');

describe("the search of the labels", () => {
  const search = async (text: string) => {
    typeInto(byId("labels-search") as HTMLInputElement, text);
    await press("labels-search-submit");
  };

  it.each(["en", "ar"] as const)(
    "sends the words, keeps the list busy until the server answers, and says when nothing matches, in %s",
    async (language) => {
      let answer: (q: string | null) => Response | Promise<Response> = () => json({ data: [label()] });
      const stub = await open({ labels: (q) => answer(q) }, language);
      let release: (response: Response) => void = () => undefined;
      answer = () => new Promise<Response>((resolve) => (release = resolve));
      await search("أحمد");
      expect(byId("labels-search-results")?.getAttribute("aria-busy")).toBe("true");
      expect(rows()).toHaveLength(1);
      await act(async () => release(json({ data: [] })));
      await settle();
      expect(byId("labels-search-results")?.getAttribute("aria-busy")).toBe("false");
      expect(byId("labels-search-empty")).not.toBeNull();
      expect(byId("label-new-empty")).toBeNull();
      expect(stub.mock.calls.some(([url]) => url.includes("labels?q="))).toBe(true);
    },
  );

  it.each(["en", "ar"] as const)(
    "keeps the search field and the words when the search fails, and asks again on retry, in %s",
    async (language) => {
      let failing = false;
      const stub = await open(
        { labels: () => (failing ? refusal("service_unavailable", 503) : json({ data: [label()] })) },
        language,
      );
      failing = true;
      await search("promo");
      expect(byId("labels-search")).not.toBeNull();
      expect(byId("labels-search-results")?.querySelector("[role=alert]")).not.toBeNull();
      failing = false;
      await click(document.querySelector<HTMLElement>('[role="alert"] button') as HTMLElement);
      await settle();
      expect((byId("labels-search") as HTMLInputElement).value).toBe("promo");
      expect(callsOf(stub, "GET", "labels").length).toBeGreaterThan(2);
    },
  );
});

describe("the states of the labels screen", () => {
  it("offers the first label to a member who may change labels", async () => {
    await open({ labels: () => json({ data: [] }) });
    expect(rows()).toHaveLength(0);
    expect(byId("label-new-empty")).not.toBeNull();
  });

  it("tells a viewer of an empty workspace so and offers no create action", async () => {
    await open({ role: "viewer", labels: () => json({ data: [] }) });
    expect(byId("labels-page")).not.toBeNull();
    expect([byId("label-new"), byId("label-new-empty")]).toEqual([null, null]);
  });

  it("shows a viewer the labels with their colour dot and offers no change", async () => {
    await open({ role: "viewer" });
    expect(rows()).toHaveLength(1);
    expect(rows()[0]?.querySelector('[data-colour="red"]')).not.toBeNull();
    expect([byId("label-edit"), byId("label-delete"), byId("label-new")]).toEqual([null, null, null]);
  });

  it("answers a failed read with an alert and a retry, and no list", async () => {
    await open({ labels: () => refusal("service_unavailable", 503) });
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    expect(byId("labels-page")).toBeNull();
  });

  it("shows the page that says access is missing when the read is refused as forbidden", async () => {
    await open({ labels: () => refusal("forbidden", 403) });
    expect(byId("forbidden")).not.toBeNull();
    expect(byId("labels-page")).toBeNull();
  });

  it("says the workspace is full at the cap and still lets a label be changed", async () => {
    const full = Array.from({ length: 100 }, (_, at) => label({ id: `label-${at}`, name: `Label ${at}` }));
    await open({ labels: () => json({ data: full }) });
    expect(byId("labels-full")).not.toBeNull();
    expect(byId("label-edit")).not.toBeNull();
  });

  it("isolates a mixed-direction name in its own run in Arabic", async () => {
    await open({ labels: () => json({ data: [label({ name: "Promo عرض" })] }) }, "ar");
    expect(rows()[0]?.querySelector("bdi")).not.toBeNull();
  });
});

describe("the label editor", () => {
  it("offers eight named swatches of at least 24 px in a radio group", async () => {
    await open({ labels: () => json({ data: [] }) });
    await press("label-new-empty");
    const group = byId("colour-choice") as HTMLElement;
    expect(group.getAttribute("role")).toBe("radiogroup");
    const radios = group.querySelectorAll('[role="radio"], input[type="radio"]');
    expect(radios.length).toBeGreaterThanOrEqual(8);
    const dots = group.querySelectorAll("[data-colour]");
    expect([...dots].map((dot) => dot.getAttribute("data-colour"))).toEqual([
      "red",
      "orange",
      "green",
      "teal",
      "blue",
      "purple",
      "pink",
      "grey",
    ]);
    expect([...dots].every((dot) => dot.className.includes("size-6"))).toBe(true);
  });
});

describe("saving a label", () => {
  it("sends the name and the chosen colour with a key and lists the new label", async () => {
    let sent: unknown;
    const stub = await open({
      labels: () => json({ data: [] }),
      answer: (call) => {
        if (call.method !== "POST" || call.path !== "labels") return undefined;
        sent = call.body;
        return json({ data: label({ id: "label-9", colour: "teal", post_count: 0 }) }, 201);
      },
    });
    await press("label-new-empty");
    typeInto(byId("named-name") as HTMLInputElement, "Promo");
    await click(byId("colour-teal") as HTMLElement);
    await press("named-save");
    expect(sent).toEqual({ name: "Promo", colour: "teal" });
    expect(callsOf(stub, "POST", "/labels")[0]?.headers["Idempotency-Key"]).toBeTruthy();
    expect(rows()).toHaveLength(1);
  });

  it("sends a change at the version it was read at", async () => {
    let sent: unknown;
    await open({
      answer: (call) => {
        if (call.method !== "PUT" || call.path !== "labels/label-1") return undefined;
        sent = call.body;
        return json({ data: label({ name: "Promo 2", version: 2 }) });
      },
    });
    await press("label-edit");
    typeInto(byId("named-name") as HTMLInputElement, "Promo 2");
    await press("named-save");
    expect(sent).toEqual({ name: "Promo 2", colour: "red", version: 1 });
  });
});

describe("a label changed by someone else meanwhile", () => {
  it("reloads the list and sends the next save at the new version", async () => {
    let reads = 0;
    const sent: unknown[] = [];
    await open({
      labels: () => json({ data: [label(++reads === 1 ? {} : { name: "Promo (theirs)", version: 2 })] }),
      answer: (call) => {
        if (call.method !== "PUT" || call.path !== "labels/label-1") return undefined;
        sent.push(call.body);
        return sent.length === 1
          ? refusal("conflict", 409, { reason: "version_changed" })
          : json({ data: label({ name: "Mine", version: 3 }) });
      },
    });
    await press("label-edit");
    typeInto(byId("named-name") as HTMLInputElement, "Mine");
    await press("named-save");
    expect(byId("named-editor")?.querySelector('[role="alert"]')).not.toBeNull();
    await press("named-save");
    expect(sent).toEqual([
      { name: "Mine", colour: "red", version: 1 },
      { name: "Mine", colour: "red", version: 2 },
    ]);
  });

  it("closes the editor when the label is gone after the reload", async () => {
    let reads = 0;
    await open({
      labels: () => json({ data: ++reads === 1 ? [label()] : [] }),
      answer: (call) =>
        call.method === "PUT" ? refusal("conflict", 409, { reason: "version_changed" }) : undefined,
    });
    await press("label-edit");
    typeInto(byId("named-name") as HTMLInputElement, "Mine");
    await press("named-save");
    expect(byId("named-editor")).toBeNull();
  });
});

describe("a label that cannot be saved", () => {
  it("will not save with no name", async () => {
    const stub = await open({ labels: () => json({ data: [] }) });
    await press("label-new-empty");
    await press("named-save");
    expect(callsOf(stub, "POST", "/labels")).toHaveLength(0);
  });

  it("keeps the editor open with an alert when the name is taken", async () => {
    await open({
      labels: () => json({ data: [] }),
      answer: (call) =>
        call.method === "POST" && call.path === "labels"
          ? refusal("conflict", 409, { reason: "label_exists" })
          : undefined,
    });
    await press("label-new-empty");
    typeInto(byId("named-name") as HTMLInputElement, "Promo");
    await press("named-save");
    expect(byId("named-editor")?.querySelector('[role="alert"]')).not.toBeNull();
    expect(rows()).toHaveLength(0);
  });

  it("cannot save while offline", async () => {
    await open({ labels: () => json({ data: [] }) });
    await press("label-new-empty");
    typeInto(byId("named-name") as HTMLInputElement, "Promo");
    act(() => void window.dispatchEvent(new Event("offline")));
    expect(byId("named-save")?.getAttribute("aria-disabled")).toBe("true");
  });
});

describe("deleting a label", () => {
  it("shows the impact first, sends nothing until confirmed, and then drops the row", async () => {
    const stub = await open({
      answer: (call) =>
        call.method === "DELETE" && call.path === "labels/label-1" ? json({ data: { posts: 2 } }) : undefined,
    });
    await press("label-delete");
    expect(byId("impact")).not.toBeNull();
    expect(callsOf(stub, "DELETE", "/labels/label-1")).toHaveLength(0);
    await press("label-delete-confirm");
    expect(callsOf(stub, "DELETE", "/labels/label-1")).toHaveLength(1);
    expect(rows()).toHaveLength(0);
  });

  it("leaves the keyboard on the row before the one that went", async () => {
    let listed = [label({ id: "label-0", name: "Kept" }), label()];
    await open({
      labels: () => json({ data: listed }),
      answer: (call) => {
        if (call.method !== "DELETE") return undefined;
        listed = listed.slice(0, 1);
        return json({ data: { posts: 2 } });
      },
    });
    const trigger = rows()[1]?.querySelector<HTMLElement>('[data-testid="action-menu"]');
    trigger?.focus();
    await click(trigger as HTMLElement);
    await settle();
    await press("label-delete");
    await press("label-delete-confirm");
    await vi.waitFor(() => {
      expect(rows()).toHaveLength(1);
      expect(rows()[0]?.contains(document.activeElement)).toBe(true);
    });
  });

  it("names the label in the title in its own direction run", async () => {
    await open();
    await press("label-delete");
    expect(document.querySelector('[role="alertdialog"] h2 bdi')).not.toBeNull();
  });

  it("keeps the label and says nothing was changed when the delete is refused", async () => {
    await open({
      answer: (call) => (call.method === "DELETE" ? refusal("service_unavailable", 503) : undefined),
    });
    await press("label-delete");
    await press("label-delete-confirm");
    expect(byId("impact")?.querySelector('[role="alert"]')).not.toBeNull();
    expect(rows()).toHaveLength(1);
  });

  it("cannot be confirmed while offline", async () => {
    const stub = await open();
    await press("label-delete");
    act(() => void window.dispatchEvent(new Event("offline")));
    expect(byId("label-delete-confirm")?.getAttribute("aria-disabled")).toBe("true");
    await click(byId("label-delete-confirm") as HTMLElement);
    expect(callsOf(stub, "DELETE", "/labels/label-1")).toHaveLength(0);
  });
});
