import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const src = resolve(import.meta.dirname, "../../src");
// A static import or re-export of a module of ours; `import type` is erased and `import()` is loaded later.
const STATIC = /^(?:import|export)\s+(?!type\s)(?:[^"';]*?\sfrom\s+)?["'](\.[^"']*)["']/gm;

const fileOf = (from: string, specifier: string) => {
  const target = join(dirname(from), specifier.replace(/\.js$/, ""));
  return [".tsx", ".ts", ""]
    .map((end) => `${target}${end}`)
    .find((file) => existsSync(file) && /\.tsx?$/.test(file));
};

function reached(roots: string[]): string[] {
  const seen = new Set(roots.map((root) => join(src, root)));
  for (const file of seen)
    for (const [, specifier] of readFileSync(file, "utf8").matchAll(STATIC)) {
      const next = fileOf(file, specifier ?? "");
      if (next) seen.add(next);
    }
  return [...seen].map((file) => relative(src, file).replaceAll("\\", "/"));
}

describe("the code every signed-in page waits for", () => {
  const frame = reached(["session/session-end.tsx", "shell/shell.tsx"]);

  it("is walked through the shell's own parts", () => {
    expect(frame).toEqual(
      expect.arrayContaining(["shell/switcher.tsx", "features/notifications/use-notices.ts"]),
    );
  });

  it.each([
    ["the first-workspace steps", "onboarding/onboarding.tsx"],
    ["the time zone list", "zones/zone-picker.tsx"],
    ["the channels page", "features/channels/channels-hub.tsx"],
    ["the connect steps", "features/channels/connect-wizard.tsx"],
    ["the page that deletes a workspace", "settings/danger-zone.tsx"],
  ])("leaves out %s", (_name, file) => {
    expect(existsSync(join(src, file))).toBe(true);
    expect(frame).not.toContain(file);
  });
});

describe("a page that only needs to send a person to sign in", () => {
  it.each([
    ["the composer", "features/composer/composer.tsx"],
    ["the posts list", "features/posts/posts-list.tsx"],
    ["a channel's page", "features/channels/channel-detail.tsx"],
  ])("%s leaves out the connect steps", (_name, page) => {
    const code = reached([page]);
    expect(code).toContain("session/use-sign-in.ts");
    expect(code).not.toContain("features/channels/connect-wizard.tsx");
  });
});

describe("a page that only needs the schedule field", () => {
  it.each([
    ["the calendar", "features/calendar/calendar-page.tsx"],
    ["a post's page", "features/posts/post-detail.tsx"],
  ])("%s leaves out the composer's publishing bar", (_name, page) => {
    const code = reached([page]);
    expect(code).toContain("features/composer/schedule-field.tsx");
    expect(code).not.toContain("features/composer/publish-bar.tsx");
    expect(code).not.toContain("features/composer/composer-data.ts");
  });
});
