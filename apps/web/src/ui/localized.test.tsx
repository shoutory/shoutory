import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act } from "react";
import {
  Button,
  ComboBox,
  Group,
  Input,
  Label,
  ListBox,
  ListBoxItem,
  useLocale,
} from "react-aria-components";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setDigits } from "../account/prefs";
import { activateLocale } from "../i18n/i18n";
import { DirText } from "./dir-text";
import { AriaLocale, LocalizedDateTime, LocalizedNumber } from "./localized";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Every root is unmounted after its test: an unmounted root no longer listens for a digit change.
const roots: Root[] = [];

afterEach(() => {
  act(() => {
    for (const root of roots.splice(0)) root.unmount();
  });
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
});

function mount(host: HTMLElement, element: React.ReactElement) {
  const root = createRoot(host);
  roots.push(root);
  act(() => root.render(element));
}

function render(locale: "en" | "ar", element: React.ReactElement) {
  i18n.load(locale, {});
  i18n.activate(locale);
  const host = document.body.appendChild(document.createElement("div"));
  mount(host, <I18nProvider i18n={i18n}>{element}</I18nProvider>);
  return host;
}

const INSTANT = new Date("2026-11-19T12:00:00Z");

describe("DirText", () => {
  it("isolates user text with its own direction and language", () => {
    const host = render(
      "en",
      <DirText lang="ar" dir="rtl">
        اسم
      </DirText>,
    );
    const text = host.querySelector("bdi");
    expect(text?.getAttribute("dir")).toBe("rtl");
    expect(text?.getAttribute("lang")).toBe("ar");
    expect(text?.textContent).toBe("اسم");
  });

  it("lets the browser pick the direction of text of unknown direction", () => {
    const host = render("ar", <DirText>order-42</DirText>);
    expect(host.querySelector("bdi")?.getAttribute("dir")).toBe("auto");
  });
});

describe("localized values", () => {
  it.each([
    ["en", "1,234,567.89"],
    ["ar", "1,234,567.89"],
  ] as const)("a number in %s uses Latin digits", (locale, expected) => {
    const host = render(locale, <LocalizedNumber value={1234567.89} />);
    expect(host.textContent).toBe(expected);
  });

  it("a date-time names a zone that is not the person's own and carries the instant in the time element", () => {
    localStorage.setItem("shoutory.zone", "Africa/Cairo");
    const host = render("en", <LocalizedDateTime value={INSTANT} timeZone="UTC" />);
    expect(host.querySelector("time")?.getAttribute("datetime")).toBe("2026-11-19T12:00:00.000Z");
    expect(host.textContent).toContain("November 19, 2026");
    expect(host.textContent).toMatch(/UTC/);
  });

  it("an Arabic date-time keeps Latin digits and the Gregorian calendar", () => {
    const host = render("ar", <LocalizedDateTime value={INSTANT} timeZone="UTC" />);
    expect(host.textContent).toContain("2026");
    expect(host.textContent).not.toMatch(/[٠-٩]/);
  });
});

function Probe() {
  const { locale, direction } = useLocale();
  return <p data-testid="probe">{`${locale} ${direction} ${new Intl.NumberFormat(locale).format(123)}`}</p>;
}

// What the app renders around every screen: Lingui's provider, then the language React Aria follows.
function renderApp(locale: "en" | "ar", digits: "latn" | "arab") {
  setDigits(digits);
  i18n.load(locale, {});
  i18n.activate(locale);
  const host = document.body.appendChild(document.createElement("div"));
  mount(
    host,
    <I18nProvider i18n={i18n}>
      <AriaLocale>
        <Probe />
        <ComboBox>
          <Label>Organization</Label>
          <Group>
            <Input />
            <Button data-testid="open">v</Button>
          </Group>
          <ListBox>
            <ListBoxItem>One</ListBoxItem>
          </ListBox>
        </ComboBox>
      </AriaLocale>
    </I18nProvider>,
  );
  return host;
}

describe("the language React Aria follows", () => {
  it.each([
    ["en", "latn", "en-u-nu-latn-ca-gregory ltr 123", "Show suggestions"],
    ["ar", "latn", "ar-u-nu-latn-ca-gregory rtl 123", undefined],
    ["ar", "arab", "ar-u-nu-arab-ca-gregory rtl ١٢٣", undefined],
  ] as const)("%s with %s digits, in a browser that asks for English", (locale, digits, probe, label) => {
    vi.spyOn(navigator, "language", "get").mockReturnValue("en-US");
    vi.spyOn(navigator, "languages", "get").mockReturnValue(["en-US"]);
    const host = renderApp(locale, digits);
    expect(host.querySelector("[data-testid=probe]")?.textContent).toBe(probe);
    const name = host.querySelector("[data-testid=open]")?.getAttribute("aria-label") ?? "";
    if (label) expect(name).toBe(label);
    else expect(name).toMatch(/[؀-ۿ]/);
  });

  // The profile changes the language through `activateLocale` and the digits through `setDigits`, while the screens
  // stay mounted.
  it("follows a language and a digit change made while it is rendered", async () => {
    vi.spyOn(navigator, "language", "get").mockReturnValue("en-US");
    vi.spyOn(navigator, "languages", "get").mockReturnValue(["en-US"]);
    const host = renderApp("en", "latn");
    const probe = () => host.querySelector("[data-testid=probe]")?.textContent;
    const button = () => host.querySelector("[data-testid=open]")?.getAttribute("aria-label");
    expect(probe()).toBe("en-u-nu-latn-ca-gregory ltr 123");
    await act(() => activateLocale("ar"));
    expect(probe()).toBe("ar-u-nu-latn-ca-gregory rtl 123");
    expect(button()).toMatch(/[؀-ۿ]/);
    act(() => setDigits("arab"));
    expect(probe()).toBe("ar-u-nu-arab-ca-gregory rtl ١٢٣");
    await act(() => activateLocale("en"));
    expect(probe()).toBe("en-u-nu-arab-ca-gregory ltr ١٢٣");
    expect(button()).toBe("Show suggestions");
  });
});
