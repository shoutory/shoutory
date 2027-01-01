import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { click, closeApp, openApp, settle, stubApi } from "../../test/support/app";
import { openCalendar, waitForCards } from "../../test/support/calendar-api";
import { PHONE, TABLET } from "./use-media-query";

afterEach(() => {
  closeApp();
  vi.restoreAllMocks();
});

// A view has one thing the person came to do: only that button is filled with the primary colour. The menu stands
// beside the page and is counted apart from it.
const MENU = 'nav[aria-label="Main navigation"]';
const filled = () => [...document.querySelectorAll("button.bg-primary, a.bg-primary")];
const primary = () => filled().flatMap((one) => (one.closest(MENU) ? [] : [one.textContent]));
const menuPrimary = () => filled().flatMap((one) => (one.closest(MENU) ? [one.textContent] : []));

function on(size: string) {
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query) =>
      ({ matches: query === size, addEventListener: vi.fn(), removeEventListener: vi.fn() }) as never,
  );
}

describe("New post leads in the menu", () => {
  it.each([
    ["a desk", ""],
    ["a tablet", TABLET],
    ["a phone", PHONE],
  ])("on %s, and nothing else there does", async (_name, size) => {
    on(size);
    stubApi();
    const { host } = await openApp("/w/w1");
    if (size === TABLET) {
      click(host.querySelector('[data-testid="menu-open"]') as HTMLElement);
      await settle();
    }
    expect(menuPrimary()).toEqual(["New post"]);
  });
});

describe("a view has at most one primary action", () => {
  it.each([
    [
      "sign-in",
      async () => {
        stubApi();
        await openApp("/sign-in");
      },
      ["Sign in"],
    ],
    [
      "the calendar",
      async () => {
        await openCalendar("/w/w1/calendar?view=week&date=2026-12-02");
        await waitForCards();
      },
      [],
    ],
  ])("%s", async (_name, open, expected) => {
    await open();
    expect(document.querySelectorAll("button").length).toBeGreaterThan(1);
    expect(primary()).toEqual(expected);
  });
});

const source = join(import.meta.dirname, "..");
const catalog = readFileSync(join(source, "messages/en.po"), "utf8");
// The words that end or refuse something for good.
const FINAL_WORDS = /^(?:Delete|Reject|Suspend|Erase)\b/;
const destructive = new Set(
  [...catalog.matchAll(/^msgid "([^"]+)"\r?\nmsgstr "([^"]*)"/gm)]
    .filter(([, , words]) => FINAL_WORDS.test(words ?? ""))
    .map(([, id]) => id ?? ""),
);

const files = readdirSync(source, { recursive: true, encoding: "utf8" }).filter(
  (name) => name.endsWith(".tsx") && !name.includes(".test."),
);

// Whether the words at the end of `before` are a button's, and then whether that button was told they end something.
function ranked(before: string): boolean | undefined {
  // The words of a dialog's confirm button are passed to it, and the dialog is told instead.
  if (/\s(?:label|confirm)=\{[^}]*$/.test(before)) {
    const dialog = [...before.matchAll(/<(?:\w*Dialog|ConfirmChange|Confirm)\b/g)].at(-1)?.index;
    return dialog === undefined ? undefined : /\sdanger(?:=\{|\s)/.test(before.slice(dialog));
  }
  const opened = [...before.matchAll(/<(Button|EffectButton)\b/g)].at(-1);
  if (!opened || before.slice(opened.index).includes(`</${opened[1]}>`)) return undefined;
  return /\srank="danger"|\sdanger(?:=\{|\s)/.test(before.slice(opened.index));
}

// Every button, and every confirm button of a dialog, whose words are destructive.
function pressedWords() {
  return files.flatMap((file) => {
    const text = readFileSync(join(source, file), "utf8");
    return [...text.matchAll(/\bid(?:=|: )"([^"]+)"/g)].flatMap((match): [string, string, boolean][] => {
      const id = match[1] ?? "";
      const answer = destructive.has(id) ? ranked(text.slice(0, match.index)) : undefined;
      return answer === undefined ? [] : [[file, id, answer]];
    });
  });
}

const FINAL_ACT = /cannot be undone/i;
const saidFinal = [...catalog.matchAll(/^msgid "([^"]+)"\r?\nmsgstr "([^"]*)"/gm)]
  .filter(([, , words]) => FINAL_ACT.test(words ?? ""))
  .map(([, id]) => id ?? "");

// A dialog that calls its act final: the button that confirms it, in that dialog or in its file, is marked.
function finalDialogs() {
  return files.flatMap((file) => {
    const text = readFileSync(join(source, file), "utf8");
    return saidFinal.flatMap((id): [string, string, boolean][] => {
      const at = text.indexOf(`"${id}"`);
      if (at === -1) return [];
      const before = text.slice(0, at);
      const opened = before.lastIndexOf("<ConfirmChange");
      const inside = opened !== -1 && !before.slice(opened).includes("</ConfirmChange>");
      const judged = inside ? before.slice(opened) : text;
      return [[file, id, /\srank="danger"|\srank=\{[^}]*"danger"|\sdanger(?:=\{|\s|$)/m.test(judged)]];
    });
  });
}

describe("the button that confirms an act its dialog calls final takes the danger rank", () => {
  const found = finalDialogs();

  it("finds the dialogs it judges", () => {
    expect(found.length).toBeGreaterThan(10);
  });

  it.each(found)("%s: %s", (_file, _id, marked) => {
    expect(marked).toBe(true);
  });
});

describe("a destructive button takes the danger rank", () => {
  const found = pressedWords();

  it("finds the buttons it judges", () => {
    expect(found.length).toBeGreaterThan(30);
  });

  it.each(found)("%s: %s", (_file, _id, ranked) => {
    expect(ranked).toBe(true);
  });
});
