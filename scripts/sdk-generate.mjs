#!/usr/bin/env node
// Writes the SDKs' types and methods from the public API document.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DOCUMENT = "apps/api/openapi/v1.json";
const NODE_OUTPUT = "packages/sdk-node/src/generated.ts";
const PYTHON_OUTPUT = "packages/sdk-python/src/shoutory/_generated.py";

// Seconds for a call the server may rightly take longer over than the clients' own limit: an import may run a minute,
// and a limit of 30 seconds would call a good one unknown.
const LIMITS = { importMedia: 90 };

// A keyword outside these would be dropped in silence and leave a wrong type, so it stops the run.
const SHAPING = ["type", "enum", "const", "anyOf", "properties", "additionalProperties", "items", "required"];
const SAYING = [
  "format",
  "description",
  "default",
  "title",
  "pattern",
  "propertyNames",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "minItems",
  "maxItems",
];
const KNOWN = new Set([...SHAPING, ...SAYING]);

function assertKnown(schema) {
  const unknown = Object.keys(schema).filter((key) => !KNOWN.has(key));
  if (unknown.length > 0) throw new Error(`the generator does not know the keyword ${unknown.join(", ")}`);
  if (schema.properties && typeof schema.additionalProperties === "object")
    throw new Error("the generator does not know properties beside additionalProperties");
  if (schema.properties && schema.anyOf)
    throw new Error("the generator does not know properties beside anyOf");
  if (schema.enum && !oneKind(schema.enum))
    throw new Error(`the generator does not know the enum ${JSON.stringify(schema.enum)}`);
}

const oneKind = (values) => {
  const kinds = new Set(values.filter((value) => value !== null).map((value) => typeof value));
  return kinds.size <= 1 && !kinds.has("boolean");
};

const HEADERS = new Set(["Idempotency-Key", "If-Match"]);
// The client's own methods, which an operation of the same name would replace.
const TAKEN = new Set(["send", "upload"]);
const BODIES = new Set(["application/json", "application/octet-stream"]);

function assertParameter({ in: place, name, schema }) {
  const known = place === "path" || place === "query" || (place === "header" && HEADERS.has(name));
  if (!known) throw new Error(`the generator does not know the ${place} parameter ${name}`);
  if (place === "query" && typesOf(schema).includes("array"))
    throw new Error(`the generator cannot write the list ${name} into a query`);
}

function assertWritable(raw) {
  if (TAKEN.has(raw.operationId)) throw new Error(`${raw.operationId} is the name of a method of the client`);
  for (const parameter of raw.parameters ?? []) assertParameter(parameter);
  const unknown = Object.keys(raw.requestBody?.content ?? {}).filter((type) => !BODIES.has(type));
  if (unknown.length > 0) throw new Error(`the generator cannot send a ${unknown.join(", ")} body`);
}

const typesOf = (schema) => [schema.type].flat().filter((type) => type !== undefined);
const union = (members) => [...new Set(members)].join(" | ");
const keyOf = (name) => (/^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name));

// An answer may gain a value in a later server, so its enums stay open; a body may not send an unknown one.
function tsEnum(schema, open) {
  const values = schema.enum.filter((value) => value !== null).map((value) => JSON.stringify(value));
  const kind = kindOf(schema);
  const wide = kind === "number" ? "(number & {})" : "(string & {})";
  const nullable = schema.enum.includes(null) || typesOf(schema).includes("null");
  return union([...values, ...(open && kind ? [wide] : []), ...(nullable ? ["null"] : [])]);
}

/** The kind of an enum's values, null aside; none when null is all it lists. */
const kindOf = (schema) => {
  const first = schema.enum.find((value) => value !== null);
  return first === undefined ? undefined : typeof first;
};

function tsObject(schema, open) {
  if (!schema.properties) {
    const rest = schema.additionalProperties;
    return `Record<string, ${typeof rest === "object" ? tsType(rest, open) : "unknown"}>`;
  }
  const required = new Set(schema.required ?? []);
  const fields = Object.entries(schema.properties).map(
    ([name, one]) => `${keyOf(name)}${required.has(name) ? "" : "?"}: ${tsType(one, open)}`,
  );
  return fields.length === 0 ? "Record<string, never>" : `{ ${fields.join("; ")} }`;
}

const TS_SCALARS = {
  string: "string",
  integer: "number",
  number: "number",
  boolean: "boolean",
  null: "null",
};

function tsOfType(type, schema, open) {
  if (type === "object") return tsObject(schema, open);
  if (type === "array") return `Array<${tsType(schema.items ?? {}, open)}>`;
  if (!(type in TS_SCALARS)) throw new Error(`the generator does not know the type ${type}`);
  return TS_SCALARS[type];
}

function tsType(schema, open) {
  assertKnown(schema);
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (schema.enum) return tsEnum(schema, open);
  if (schema.anyOf) return union(schema.anyOf.map((one) => tsType(one, open)));
  const types = typesOf(schema);
  if (types.length === 0) return schema.properties ? tsObject(schema, open) : "unknown";
  return union(types.map((type) => tsOfType(type, schema, open)));
}

const pascal = (name) =>
  name
    .split(/[^A-Za-z0-9]+/)
    .map((word) => word.slice(0, 1).toUpperCase() + word.slice(1))
    .join("");

const jsonSchemaOf = (content) => content?.content?.["application/json"]?.schema;

/** `true` for a version the call must give, `"optional"` for one it may. */
function ifMatchOf(headers) {
  const found = headers.find((one) => one.name === "If-Match");
  if (!found) return false;
  return found.required === false ? "optional" : true;
}

/** One operation as both outputs read it; the uploads of raw bytes have no method, `upload` replaces them. */
function operationOf(path, method, raw) {
  assertWritable(raw);
  const parameters = raw.parameters ?? [];
  const named = (place) => parameters.filter((one) => one.in === place);
  const headers = new Set(named("header").map((one) => one.name));
  const answers = Object.entries(raw.responses)
    .filter(([status]) => status.startsWith("2"))
    .map(([status, answer]) => ({ status, schema: jsonSchemaOf(answer) }));
  return {
    id: raw.operationId,
    method: method.toUpperCase(),
    path,
    inputs: [...named("path"), ...named("query")],
    query: named("query").map((one) => one.name),
    keyed: headers.has("Idempotency-Key"),
    ifMatch: ifMatchOf(named("header")),
    body: jsonSchemaOf(raw.requestBody),
    answers,
  };
}

function operationsOf(document, limits) {
  const operations = Object.entries(document.paths)
    .flatMap(([path, item]) => Object.entries(item).map(([method, raw]) => [path, method, raw]))
    .filter(([, , raw]) => !raw.requestBody?.content?.["application/octet-stream"])
    .map(([path, method, raw]) => operationOf(path, method, raw));
  const unused = Object.keys(limits).filter((id) => !operations.some((one) => one.id === id));
  if (unused.length > 0) throw new Error(`a time limit names no operation: ${unused.join(", ")}`);
  return operations.map((one) => ({ ...one, limit: limits[one.id] }));
}

function tsAnswer(operation) {
  const members = operation.answers.map(({ schema }) => (schema ? tsType(schema, true) : "undefined"));
  return union(members);
}

function tsInput(operation) {
  const fields = operation.inputs.map(
    ({ name, required, schema }) => `${keyOf(name)}${required ? "" : "?"}: ${tsType(schema, false)}`,
  );
  if (operation.ifMatch) fields.push(`if_match${operation.ifMatch === true ? "" : "?"}: string | number`);
  if (operation.body) fields.push(`body: ${pascal(operation.id)}Body`);
  if (fields.length === 0) return "input?: Record<string, never>";
  const needed = operation.ifMatch === true || operation.body || operation.inputs.some((one) => one.required);
  return `input${needed ? "" : "?"}: { ${fields.join("; ")} }`;
}

function tsMethod(operation) {
  const name = pascal(operation.id);
  const spec = [
    `method: ${JSON.stringify(operation.method)}`,
    `path: ${JSON.stringify(operation.path)}`,
    `query: [${operation.query.map((one) => JSON.stringify(one)).join(", ")}]`,
    `keyed: ${operation.keyed}`,
    ...(operation.ifMatch ? [`ifMatch: ${JSON.stringify(operation.ifMatch)}`] : []),
    ...(operation.body ? ["body: true"] : []),
    ...(operation.limit ? [`limitMs: ${operation.limit * 1000}`] : []),
  ].join(", ");
  return [
    `  ${operation.id}(${tsInput(operation)}, options?: CallOptions): Promise<${name}Answer> {`,
    `    return this.send<${name}Answer>({ ${spec} }, input, options);`,
    "  }",
  ].join("\n");
}

const PY_SCALARS = { string: "str", integer: "int", number: "float", boolean: "bool", null: "None" };
const PY_RESERVED = new Set(
  (
    "False None True and as assert async await break class continue def del elif else except finally for from global " +
    "if import in is lambda nonlocal not or pass raise return try while with yield self body if_match timeout " +
    "idempotency_key"
  ).split(" "),
);
const snake = (name) => name.replace(/(?<!^)(?=[A-Z])/g, "_").toLowerCase();
const pyValue = (value) => (typeof value === "boolean" ? (value ? "True" : "False") : JSON.stringify(value));

function pyEnum(schema, open) {
  const values = schema.enum.filter((value) => value !== null).map(pyValue);
  const kind = kindOf(schema);
  const listed = kind ? [`Literal[${values.join(", ")}]`] : [];
  const wide = kind === "number" ? "int" : "str";
  const nullable = schema.enum.includes(null) || typesOf(schema).includes("null");
  return union([...listed, ...(open && kind ? [wide] : []), ...(nullable ? ["None"] : [])]);
}

// A class body cannot hold keys such as `class` or `content-type`, so every type is declared by a call. A second type
// of one name gets a number; the types a type names are declared before it. A name a body or an answer is exported
// under goes only to the object that is that whole type.
function declare({ declared, reserved, top, name }, fields) {
  const textOf = (given) =>
    fields.length === 0
      ? `${given} = TypedDict("${given}", {})`
      : [`${given} = TypedDict(`, `    "${given}",`, "    {", ...fields, "    },", ")"].join("\n");
  const taken = (one) =>
    (!top && reserved.has(one)) || (declared.has(one) && declared.get(one) !== textOf(one));
  let given = name;
  for (let next = 2; taken(given); next += 1) given = `${name}${next}`;
  declared.set(given, textOf(given));
  return given;
}

function pyObject(schema, at) {
  if (!schema.properties) {
    const rest = schema.additionalProperties;
    return `dict[str, ${typeof rest === "object" ? pyType(rest, { ...at, top: false }) : "object"}]`;
  }
  const required = new Set(schema.required ?? []);
  const fields = Object.entries(schema.properties).map(([key, one]) => {
    const type = pyType(one, { ...at, top: false, name: at.name + pascal(key) });
    return `        ${JSON.stringify(key)}: ${required.has(key) ? type : `NotRequired[${type}]`},`;
  });
  return declare(at, fields);
}

function pyOfType(type, schema, at) {
  if (type === "object") return pyObject(schema, at);
  if (type === "array")
    return `list[${pyType(schema.items ?? {}, { ...at, top: false, name: `${at.name}Item` })}]`;
  if (!(type in PY_SCALARS)) throw new Error(`the generator does not know the type ${type}`);
  return PY_SCALARS[type];
}

// `at` says whether enums stay open, the name a type found here would take, whether it is the whole of a body or an
// answer, and where types are declared.
function pyType(schema, at) {
  assertKnown(schema);
  if (schema.const !== undefined) return schema.const === null ? "None" : `Literal[${pyValue(schema.const)}]`;
  if (schema.enum) return pyEnum(schema, at.open);
  if (schema.anyOf) return union(schema.anyOf.map((one) => pyType(one, at)));
  const types = typesOf(schema);
  if (types.length === 0) return schema.properties ? pyObject(schema, at) : "object";
  return union(types.map((type) => pyOfType(type, schema, at)));
}

// A named type for a body or an answer: an object declares itself under the name, anything else is an alias.
function pyNamed(schema, name, at) {
  const top = !schema.anyOf && typesOf(schema).length < 2;
  const type = pyType(schema, { ...at, name, top });
  if (type !== name) at.declared.set(name, `${name} = ${type}`);
}

// Two statuses that answer with one shape are one type.
const answerSchemas = (operation) => [
  ...new Map(
    operation.answers.flatMap(({ schema }) => (schema ? [[JSON.stringify(schema), schema]] : [])),
  ).values(),
];

const exportedNames = (operation) => [
  ...(operation.body ? [`${pascal(operation.id)}Body`] : []),
  ...(answerSchemas(operation).length > 0 ? [`${pascal(operation.id)}Answer`] : []),
];

function pyTypes(operation, declared, reserved) {
  const name = pascal(operation.id);
  if (operation.body) pyNamed(operation.body, `${name}Body`, { open: false, declared, reserved });
  const schemas = answerSchemas(operation);
  if (schemas.length === 0) return;
  const whole = schemas.length === 1 ? schemas[0] : { anyOf: schemas };
  pyNamed(whole, `${name}Answer`, { open: true, declared, reserved });
}

function pyParameter({ name, required, schema }) {
  if (PY_RESERVED.has(name) || !/^[a-z_]\w*$/.test(name))
    throw new Error(`${name} cannot be the name of a Python argument`);
  const at = { name: pascal(name), open: false, declared: new Map(), reserved: new Set() };
  const type = pyType(schema, at);
  return `${name}: ${required ? type : `${type} | None = None`}`;
}

function pyReturn(operation) {
  const name = `${pascal(operation.id)}Answer`;
  if (operation.answers.every(({ schema }) => !schema)) return "None";
  return operation.answers.some(({ schema }) => !schema) ? `${name} | None` : name;
}

const pyDict = (names) => `{${names.map((name) => `"${name}": ${name}`).join(", ")}}`;

function pyCall(operation) {
  const paths = operation.inputs.map((one) => one.name).filter((name) => !operation.query.includes(name));
  return [
    JSON.stringify(operation.method),
    JSON.stringify(operation.path),
    pyDict(paths),
    pyDict(operation.query),
    ...(operation.ifMatch === true ? ["if_match=if_match"] : []),
    ...(operation.ifMatch === "optional" ? ["if_match=... if if_match is None else if_match"] : []),
    ...(operation.body ? ["body=body"] : []),
    ...(operation.keyed ? ["keyed=True", "idempotency_key=idempotency_key"] : []),
    "timeout=timeout",
    ...(operation.limit ? [`own_limit=${operation.limit}`] : []),
  ];
}

function pyMethod(operation) {
  const given = [
    ...operation.inputs.map(pyParameter),
    ...(operation.ifMatch === true ? ["if_match: str | int"] : []),
    ...(operation.ifMatch === "optional" ? ["if_match: str | int | None = None"] : []),
    ...(operation.body ? [`body: ${pascal(operation.id)}Body`] : []),
    ...(operation.keyed ? ["idempotency_key: str | None = None"] : []),
    "timeout: float | None = None",
  ];
  const answer = pyReturn(operation);
  const call = ["self._call(", ...pyCall(operation).map((one) => `            ${one},`), "        )"].join(
    "\n",
  );
  return [
    `    def ${snake(operation.id)}(`,
    "        self,",
    "        *,",
    ...given.map((one) => `        ${one},`),
    `    ) -> ${answer}:`,
    answer === "None" ? `        ${call}` : `        return cast("${answer}", ${call})`,
  ].join("\n");
}

const PY_BASE = `class Operations:
    """One method for each operation of the public API; a subclass says how a call is sent."""

    def _call(
        self,
        method: str,
        path: str,
        path_values: dict[str, object],
        query: dict[str, object],
        *,
        if_match: object = ...,
        body: object = ...,
        keyed: bool = False,
        idempotency_key: str | None = None,
        timeout: float | None = None,
        own_limit: float | None = None,
    ) -> object:
        raise NotImplementedError`;

const HEADER = `Written by scripts/sdk-generate.mjs from ${DOCUMENT}. Do not edit.`;

function pythonOf(operations) {
  const declared = new Map();
  const reserved = new Set(operations.flatMap(exportedNames));
  for (const operation of operations) pyTypes(operation, declared, reserved);
  const methods = [PY_BASE, ...operations.map(pyMethod)].join("\n\n");
  return [
    `# ${HEADER}\nfrom typing import Literal, NotRequired, TypedDict, cast`,
    ["__all__ = [", ...[...reserved].map((name) => `    "${name}",`), "]"].join("\n"),
    [...declared.values()].join("\n\n"),
    "",
    `${methods}\n`,
  ].join("\n\n");
}

function typescriptOf(operations) {
  const types = operations.flatMap((operation) => {
    const name = pascal(operation.id);
    const body = operation.body ? [`export type ${name}Body = ${tsType(operation.body, false)};`] : [];
    return [...body, `export type ${name}Answer = ${tsAnswer(operation)};`];
  });
  return [
    `// ${HEADER}`,
    'import { type CallOptions, Transport } from "./request.js";',
    ...types,
    "export class Shoutory extends Transport {",
    operations.map(tsMethod).join("\n\n"),
    "}",
    "",
  ].join("\n\n");
}

export function generate(document, limits = {}) {
  const operations = operationsOf(document, limits);
  return { typescript: typescriptOf(operations), python: pythonOf(operations) };
}

// The repository's formatter lays the file out, so the committed file passes the same check as every other.
function formatted(path, text) {
  const biome = join(ROOT, "node_modules/@biomejs/biome/bin/biome");
  const run = spawnSync(process.execPath, [biome, "format", `--stdin-file-path=${path}`], {
    cwd: ROOT,
    input: text,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (run.status !== 0) throw new Error(`the formatter refused ${path}: ${run.stderr}`);
  return run.stdout;
}

function outputs(document) {
  const { typescript, python } = generate(document, LIMITS);
  return [
    [NODE_OUTPUT, formatted(NODE_OUTPUT, typescript)],
    [PYTHON_OUTPUT, python],
  ];
}

const textOf = (path) => (existsSync(path) ? readFileSync(path, "utf8").replaceAll("\r\n", "\n") : "");

export const staleFiles = (document) =>
  outputs(document)
    .filter(([path, text]) => textOf(join(ROOT, path)) !== text)
    .map(([path]) => path);

function main() {
  const document = JSON.parse(readFileSync(join(ROOT, DOCUMENT), "utf8"));
  for (const [path, text] of outputs(document)) {
    mkdirSync(dirname(join(ROOT, path)), { recursive: true });
    writeFileSync(join(ROOT, path), text);
  }
}

// Node loads the script by its real path, while the command may name it through a linked folder.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
