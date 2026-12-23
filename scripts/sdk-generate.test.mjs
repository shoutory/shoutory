import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { generate, staleFiles } from "./sdk-generate.mjs";

const string = { type: "string" };
const object = (properties, required = Object.keys(properties)) => ({ type: "object", properties, required });
const json = (schema) => ({ content: { "application/json": { schema } } });

// Every shape the public document uses, in one operation.
const data = object(
  {
    id: string,
    state: { type: "string", enum: ["new", "old"] },
    gone: { type: ["string", "null"], enum: ["x"] },
    size: { type: "integer", minimum: 0, default: 1, description: "bytes" },
    tags: { type: "array", items: string, maxItems: 3 },
    extra: { type: "object", additionalProperties: { type: "boolean" } },
    free: {},
    "content-type": { type: "string", format: "x", maxLength: 9 },
    either: { anyOf: [string, { type: "number" }] },
    kind: { const: "fixed", type: "string" },
    nothing: { type: "object" },
  },
  ["id", "state", "gone", "size", "tags", "extra", "free", "either", "kind", "nothing"],
);
const DOCUMENT = {
  paths: {
    "/things/{thing_id}": {
      patch: {
        operationId: "updateThing",
        parameters: [
          { in: "path", name: "thing_id", required: true, schema: string },
          { in: "query", name: "limit", required: false, schema: { type: "integer" } },
          { in: "header", name: "Idempotency-Key", required: true, schema: string },
          { in: "header", name: "If-Match", required: true, schema: string },
        ],
        requestBody: json(object({ name: string, mode: { type: "string", enum: ["a", "b"] } }, ["name"])),
        responses: { 200: json(object({ data })), 204: {}, default: json(string) },
      },
    },
  },
};

const has = (text, line) => assert.ok(text.includes(line), `missing:\n${line}\n\nin:\n${text}`);

test("a body is closed and an answer's enums are open in TypeScript", () => {
  const { typescript } = generate(DOCUMENT);
  has(typescript, 'export type UpdateThingBody = { name: string; mode?: "a" | "b" };');
  has(
    typescript,
    'export type UpdateThingAnswer = { data: { id: string; state: "new" | "old" | (string & {}); ' +
      'gone: "x" | (string & {}) | null; size: number; tags: Array<string>; extra: Record<string, boolean>; ' +
      'free: unknown; "content-type"?: string; either: string | number; kind: "fixed"; ' +
      "nothing: Record<string, unknown> } } | undefined;",
  );
  has(
    typescript,
    "updateThing(input: { thing_id: string; limit?: number; if_match: string | number; body: UpdateThingBody }, " +
      "options?: CallOptions): Promise<UpdateThingAnswer> {",
  );
  has(
    typescript,
    '{ method: "PATCH", path: "/things/{thing_id}", query: ["limit"], keyed: true, ifMatch: true, body: true }',
  );
});

const typed = (name, fields) =>
  [
    `${name} = TypedDict(`,
    `    "${name}",`,
    "    {",
    ...fields.map((one) => `        ${one},`),
    "    },",
    ")",
  ].join("\n");

const METHOD = `    def update_thing(
        self,
        *,
        thing_id: str,
        limit: int | None = None,
        if_match: str | int,
        body: UpdateThingBody,
        idempotency_key: str | None = None,
        timeout: float | None = None,
    ) -> UpdateThingAnswer | None:`;

test("the same document gives Python's types and methods", () => {
  const { python } = generate(DOCUMENT);
  has(python, typed("UpdateThingBody", ['"name": str', '"mode": NotRequired[Literal["a", "b"]]']));
  has(
    python,
    typed("UpdateThingAnswerData", [
      '"id": str',
      '"state": Literal["new", "old"] | str',
      '"gone": Literal["x"] | str | None',
      '"size": int',
      '"tags": list[str]',
      '"extra": dict[str, bool]',
      '"free": object',
      '"content-type": NotRequired[str]',
      '"either": str | float',
      '"kind": Literal["fixed"]',
      '"nothing": dict[str, object]',
    ]),
  );
  has(python, typed("UpdateThingAnswer", ['"data": UpdateThingAnswerData']));
  has(python, METHOD);
  has(python, 'self._call(\n            "PATCH",\n            "/things/{thing_id}",');
});

const get = (operationId, responses, requestBody) => ({
  get: { operationId, responses, ...(requestBody ? { requestBody } : {}) },
});
// Two answers of different shapes, an object or nothing, and a field whose nested type would take another's name.
const AWKWARD = {
  paths: {
    "/made": get("makeThing", { 200: json(object({ one: string })), 201: json(object({ two: string })) }),
    "/maybe": get("findThing", {
      200: json({ type: ["object", "null"], properties: { one: string }, required: ["one"] }),
    }),
    "/post": get("getPost", { 200: json(object({ body: object({ text: string }) })) }),
    "/answer": get("getPostAnswer", { 200: json(object({ ok: string })) }, json(object({ size: string }))),
  },
};

/** What an import needs: each name assigned once, and only after the names its assignment uses. */
function assignedInOrder(python) {
  const types = python.slice(0, python.indexOf("class Operations:"));
  const assigned = [...types.matchAll(/^(\w+) = ([\s\S]*?)(?=\n\n|\n\w+ = |$(?![\s\S]))/gm)];
  const names = new Set(assigned.map(([, name]) => name));
  const seen = new Set();
  for (const [, name, value] of assigned) {
    assert.ok(!seen.has(name), `${name} is assigned twice`);
    const used = value.replaceAll(/"[^"]*"/g, "").match(/\b\w+\b/g) ?? [];
    for (const one of used.filter((word) => names.has(word)))
      assert.ok(seen.has(one), `${name} uses ${one} before it is there`);
    seen.add(name);
  }
  return names;
}

test("two shapes of answer, an object or nothing, and a clash of names give Python that imports", () => {
  const { python } = generate(AWKWARD);
  const names = assignedInOrder(python);
  for (const name of ["MakeThingAnswer", "FindThingAnswer", "GetPostAnswer", "GetPostAnswerBody"])
    assert.ok(names.has(name), name);
  has(python, typed("GetPostAnswerBody", ['"size": str']));
  assert.match(python, /^MakeThingAnswer = (\w+) \| (?!\1$)\w+$/m);
  assert.match(python, /^FindThingAnswer = (?!FindThingAnswer\b)\w+ \| None$/m);
});

test("a body with no field is an empty TypedDict in Python", () => {
  const changed = structuredClone(DOCUMENT);
  changed.paths["/things/{thing_id}"].patch.requestBody = json(object({}));
  has(generate(changed).python, 'UpdateThingBody = TypedDict("UpdateThingBody", {})');
});

test("Python exports the names of bodies and answers only", () => {
  const { python } = generate(DOCUMENT);
  has(python, '__all__ = [\n    "UpdateThingBody",\n    "UpdateThingAnswer",\n]');
});

test("an enum that lists null first keeps its kind, and one of null alone is null", () => {
  const changed = structuredClone(DOCUMENT);
  changed.paths["/things/{thing_id}"].patch.responses = {
    200: json(object({ size: { enum: [null, 1, 2] }, gone: { enum: [null] } })),
  };
  const { typescript, python } = generate(changed);
  has(typescript, "{ size: 1 | 2 | (number & {}) | null; gone: null }");
  has(python, typed("UpdateThingAnswer", ['"size": Literal[1, 2] | int | None', '"gone": None']));
});

test("a time limit of an operation reaches both clients, and a name without an operation stops the run", () => {
  const { typescript, python } = generate(DOCUMENT, { updateThing: 90 });
  has(typescript, "body: true, limitMs: 90000 }");
  has(python, "timeout=timeout,\n            own_limit=90,");
  assert.throws(() => generate(DOCUMENT, { gone: 90 }), /gone/);
});

test("a version the call may leave out is optional in both clients", () => {
  const changed = structuredClone(DOCUMENT);
  const header = changed.paths["/things/{thing_id}"].patch.parameters.find((one) => one.name === "If-Match");
  header.required = false;
  const { typescript, python } = generate(changed);
  has(typescript, "if_match?: string | number; body: UpdateThingBody }");
  has(typescript, 'ifMatch: "optional"');
  has(python, "if_match: str | int | None = None,");
  has(python, "if_match=... if if_match is None else if_match,");
});

const body = (schema) => (operation) => {
  operation.requestBody = json(schema);
};
const parameter = (place, name, schema) => (operation) => {
  operation.parameters.push({ in: place, name, required: false, schema });
};
const named = (operationId) => (operation) => {
  operation.operationId = operationId;
};
const UNWRITABLE = [
  ["a keyword it does not know", body({ oneOf: [string] }), /oneOf/],
  [
    "a body that is neither JSON nor bytes",
    (operation) => {
      operation.requestBody = { content: { "multipart/form-data": { schema: object({ name: string }) } } };
    },
    /multipart\/form-data/,
  ],
  ["a header it does not know", parameter("header", "X-Team", string), /X-Team/],
  ["a cookie", parameter("cookie", "session", string), /session/],
  ["anyOf beside properties", body({ anyOf: [string], properties: { name: string } }), /anyOf/],
  ["a method of the client as an operation", named("send"), /send/],
  ["the upload as an operation", named("upload"), /upload/],
  ["a list in the query", parameter("query", "ids", { type: "array", items: string }), /ids/],
  ["an enum of two kinds", body(object({ size: { enum: ["a", 1] } })), /enum/],
  ["an enum of booleans", body(object({ on: { type: "boolean", enum: [true] } })), /enum/],
];

test("what the generator cannot write stops it", async (suite) => {
  for (const [title, change, reason] of UNWRITABLE)
    await suite.test(title, () => {
      const changed = structuredClone(DOCUMENT);
      change(changed.paths["/things/{thing_id}"].patch);
      assert.throws(() => generate(changed), reason);
    });
});

test("a run through a linked folder writes both files", (t) => {
  const temporary = mkdtempSync(join(tmpdir(), "sdk-generate-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const real = join(temporary, "real");
  const linked = join(temporary, "linked");
  const root = fileURLToPath(new URL("../", import.meta.url));
  for (const file of ["scripts/sdk-generate.mjs", "apps/api/openapi/v1.json"]) {
    mkdirSync(join(real, file, ".."), { recursive: true });
    copyFileSync(join(root, file), join(real, file));
  }
  symlinkSync(join(root, "node_modules"), join(real, "node_modules"), "junction");
  symlinkSync(real, linked, "junction");
  const run = spawnSync(process.execPath, [join(linked, "scripts/sdk-generate.mjs")], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(existsSync(join(real, "packages/sdk-node/src/generated.ts")));
  assert.ok(existsSync(join(real, "packages/sdk-python/src/shoutory/_generated.py")));
});

test("the committed SDK files are the ones the committed document gives", () => {
  const document = JSON.parse(readFileSync(new URL("../apps/api/openapi/v1.json", import.meta.url), "utf8"));
  assert.deepEqual(staleFiles(document), []);
});

test("a change of the document without regeneration is reported", () => {
  const document = JSON.parse(readFileSync(new URL("../apps/api/openapi/v1.json", import.meta.url), "utf8"));
  document.paths["/api/v1/me"].get.operationId = "getMyself";
  assert.deepEqual(staleFiles(document), [
    "packages/sdk-node/src/generated.ts",
    "packages/sdk-python/src/shoutory/_generated.py",
  ]);
});
