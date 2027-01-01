import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { ICON_NAMES, Icon } from "./icon";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
});

const draw = (element: React.ReactElement) => {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root?.render(element));
  return host;
};

// The ones that point along the reading direction.
const TURNING = ["previous", "next"];

describe("an icon", () => {
  it.each(ICON_NAMES)("%s is hidden from a screen reader and 20 px in the colour of its words", (name) => {
    const svg = draw(<Icon name={name} />).querySelector("svg") as SVGElement;
    expect(svg.getAttribute("aria-hidden")).toBe("true");
    expect([svg.getAttribute("width"), svg.getAttribute("stroke")]).toEqual(["20", "currentColor"]);
    expect(svg.classList.contains("rtl:-scale-x-100")).toBe(TURNING.includes(name));
  });

  it("has one meaning: no two names draw the same glyph", () => {
    const drawn = draw(
      <ul>
        {ICON_NAMES.map((name) => (
          <li key={name}>
            <Icon name={name} />
          </li>
        ))}
      </ul>,
    );
    const glyphs = [...drawn.querySelectorAll("svg")].map((svg) => svg.innerHTML);
    expect(new Set(glyphs).size).toBe(ICON_NAMES.length);
  });

  it.each([16, 24] as const)("is %s px where a tag or an empty state asks for it", (size) => {
    const svg = draw(<Icon name="next" size={size} />).querySelector("svg");
    expect(svg?.getAttribute("width")).toBe(String(size));
  });
});
