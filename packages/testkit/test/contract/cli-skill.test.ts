import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { COMMANDS } from "../../../cli/src/cli.js";

const FOLDER = "shoutory";
const folder = new URL(`../../../cli/skills/${FOLDER}/`, import.meta.url);
const read = (file: string) => {
  const url = new URL(file, folder);
  return existsSync(url) ? readFileSync(fileURLToPath(url), "utf8").replaceAll("\r\n", "\n") : "";
};

const skill = () => read("SKILL.md");
const frontmatter = () =>
  (parse(/^---\n([\s\S]*?)\n---\n/.exec(skill())?.[1] ?? "{}") ?? {}) as Record<string, unknown>;

/** The part of the command reference under the heading of one command. */
function sectionOf(name: string): string {
  const sections = read("references/commands.md").split(/^## /m);
  return sections.find((section) => section.startsWith(`${name}\n`)) ?? "";
}

describe("the agent skill folder", () => {
  it("is named after its folder and describes itself within the limit", () => {
    const { name, description } = frontmatter();
    expect(name).toBe(FOLDER);
    expect(String(description ?? "").length).toBeGreaterThan(0);
    expect(String(description ?? "").length).toBeLessThanOrEqual(1024);
  });

  it("links only to reference files that are there", () => {
    const links = [...skill().matchAll(/\]\((references\/[^)#]+)\)/g)].map((match) => match[1] ?? "");
    expect(links).toContain("references/commands.md");
    expect(links).toContain("references/approval.md");
    expect(links.filter((link) => read(link) === "")).toEqual([]);
  });

  it("states the daily cap and the approval rules", () => {
    expect(skill()).toContain("3 posts a day");
    const rules = read("references/approval.md");
    for (const fact of ["3 posts a day", "--require-approval", "--allow-delete", "Settings > Agents"]) {
      expect(rules).toContain(fact);
    }
  });
});

it.each(COMMANDS.map((command) => [command.name, command.usage] as const))(
  "the reference of %s shows its usage and what it is not for",
  (name, usage) => {
    expect(sectionOf(name)).toContain(`shoutory-cli ${usage}\n`);
    expect(sectionOf(name)).toMatch(/^Not for: \S.+/m);
  },
);
