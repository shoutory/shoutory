import { afterEach, describe, expect, it, vi } from "vitest";
import { startFonts } from "./start-fonts.js";

const latin = ['400 1em "IBM Plex Sans"', '500 1em "IBM Plex Sans"'];
const arabic = ['400 1em "IBM Plex Sans Arabic"', '500 1em "IBM Plex Sans Arabic"'];
const heading = '400 1em "Bricolage Grotesque Variable"';

describe("the faces fetched ahead of the first screen, with no bold one to hold it back", () => {
  afterEach(() => {
    Reflect.deleteProperty(document, "fonts");
  });

  it.each([
    ["en" as const, [heading, ...latin]],
    ["ar" as const, [heading, ...latin, ...arabic]],
  ])("in %s are the ones it draws with", (locale, faces) => {
    const load = vi.fn((_face: string, _sample: string) => Promise.resolve([]));
    Object.defineProperty(document, "fonts", { value: { load }, configurable: true });
    startFonts(locale);
    expect(load.mock.calls.map(([face]) => face)).toEqual(faces);
  });
});
