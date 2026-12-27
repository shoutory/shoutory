import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// Nothing a client reads leaves the public API without a mark: the check compares two documents, fails on a removal,
// and passes one that stands in the accepted list with its reason or was deprecated with a date that has passed.
const SCRIPT = fileURLToPath(new URL("../../../../scripts/api-compat.mjs", import.meta.url));
const IMAGE = "tufin/oasdiff@sha256:7e3e566705f9076de86bd02928d24bedeafd09194aece0ff36a9e29385bbe456";
const REMOVED =
  "GET /api/v1/things removed the required property `data/name` from the response with the `200` status";

const operation = (properties, extra = {}) => ({
  get: {
    ...extra,
    responses: {
      200: {
        description: "ok",
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["data"],
              properties: {
                data: { type: "object", required: Object.keys(properties), properties },
              },
            },
          },
        },
      },
    },
  },
});
const text = { type: "string" };
const documentOf = (paths) => ({ openapi: "3.1.0", info: { title: "probe", version: "1" }, paths });

let folder;
const written = (name, content) => {
  const path = join(folder, name);
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
  return path;
};
const compare = (base, revision, accepted) => {
  const args = [SCRIPT, written("base.json", base), written("revision.json", revision)];
  if (accepted !== undefined) args.push("--accepted", written("accepted.txt", accepted));
  const run = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 120_000 });
  return { status: run.status, output: `${run.stdout}${run.stderr}` };
};

const both = documentOf({ "/api/v1/things": operation({ id: text, name: text }) });
const without = documentOf({ "/api/v1/things": operation({ id: text }) });

describe("the compatibility check of the public API", () => {
  before(() => {
    folder = mkdtempSync(join(tmpdir(), "api-compat-"));
  });
  after(() => rmSync(folder, { recursive: true, force: true }));

  it("fails for a removed field and names it", () => {
    const { status, output } = compare(both, without);
    assert.match(output, /data\/name/);
    assert.equal(status, 1);
  });

  it("passes the removal that the accepted list holds with its reason", () => {
    assert.equal(compare(both, without, `${REMOVED} # nobody has installed the product\n`).status, 0);
  });

  it("fails for a line of the accepted list that matches no change", () => {
    const { status, output } = compare(both, both, `${REMOVED} # stale\n`);
    assert.match(output, /matches no change/);
    assert.equal(status, 1);
  });

  it("passes the removal of a route that was deprecated with a date that has passed", () => {
    const marked = { deprecated: true, "x-sunset": "2026-01-01" };
    const old = documentOf({ "/api/v1/old": operation({ id: text }, marked), ...both.paths });
    assert.equal(compare(old, both).status, 0);
    const unmarked = documentOf({ "/api/v1/old": operation({ id: text }), ...both.paths });
    assert.equal(compare(unmarked, both).status, 1);
  });

  it("passes the document of this checkout against the last release", () => {
    const run = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8", timeout: 120_000 });
    assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  });

  it("runs the pinned image with no network", () => {
    const source = readFileSync(SCRIPT, "utf8");
    assert.ok(source.includes(IMAGE));
    assert.match(source, /"--network",\s*"none"/);
  });
});
