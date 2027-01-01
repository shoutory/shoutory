import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(import.meta.dirname, "index.css"), "utf8");

// The body of the block that begins with `head`, to the brace at the start of a line that closes it.
const block = (head: string) =>
  css.slice(css.indexOf(`${head} {\n`) + head.length + 3).split(/^\}$/m)[0] ?? "";

const keyframes = (name: string) => block(`@keyframes ${name}`);
const REDUCED = block("@media (prefers-reduced-motion: reduce)");

// What comes and goes, and how each does with motion: [the part, its entrance, its exit].
const PARTS = [
  ["[data-placement]", "slide-in var(--motion-base)", "slide-out var(--motion-fast)"],
  [".motion-overlay", "fade-in var(--motion-slow)", "fade-out var(--motion-base)"],
  [".motion-dialog", "grow-in var(--motion-slow)", "grow-out var(--motion-base)"],
  [".motion-drawer", "enter-side var(--motion-slow)", "leave-side var(--motion-base)"],
] as const;

describe("movement", () => {
  // Leaving is quicker than coming.
  it.each(PARTS)("%s comes by %s and goes by %s", (part, entering, exiting) => {
    expect(css).toContain(`${part}[data-entering] {\n  animation: ${entering};`);
    expect(css).toContain(`${part}[data-exiting] {\n  animation: ${exiting} forwards;`);
  });

  it("answers the pointer and a press in --motion-fast's 100 ms", () => {
    const button = readFileSync(join(import.meta.dirname, "ui/button.tsx"), "utf8");
    expect(button).toContain("transition-[translate,background-color,box-shadow] duration-100 ease-out");
    const link = readFileSync(join(import.meta.dirname, "shell/page-link.tsx"), "utf8");
    expect(link).toContain("transition-colors duration-100");
  });

  it("slides a menu 4 px from the side it hangs on, and grows a dialog from 97%", () => {
    expect(css).toMatch(/\[data-placement\] \{\n {2}--slide: -4px;/);
    expect(css).toMatch(/\[data-placement="top"\] \{\n {2}--slide: 4px;/);
    expect(keyframes("slide-in")).toContain("translate: 0 var(--slide);");
    expect(keyframes("grow-in")).toContain("scale: 0.97;");
  });

  it("raises a dialog as a sheet on a phone", () => {
    const phone = block("@media (width < 48rem)");
    for (const name of ["rise-in", "rise-out"]) expect(phone).toContain(`animation-name: ${name};`);
    expect(keyframes("rise-in")).toContain("translate: 0 100%;");
  });

  it("leaves only the fade under reduced motion", () => {
    for (const [part] of PARTS) {
      expect(REDUCED).toContain(`${part}[data-entering]`);
      expect(REDUCED).toContain(`${part}[data-exiting]`);
    }
    const names = [...REDUCED.matchAll(/animation-name: ([\w-]+)/g)].map(([, name]) => name);
    expect(names).toEqual(["fade-in", "fade-out"]);
    // The general rule ends every animation at once; the fade is given its time back.
    expect(REDUCED.match(/animation-duration: var\(--fade\) !important;/g)).toHaveLength(2);
    for (const fade of ["fade-in", "fade-out"])
      expect(keyframes(fade).match(/[a-z-]+(?=:)/g)).toEqual(["opacity"]);
  });
});
