import { strict as assert } from "node:assert";
import { test } from "node:test";
import { expandPolicy, shapeProblems, summaryOf, withoutRegistryObjects } from "./catalog-diff.mjs";

const ONE = (purpose) => `(( SELECT app.job_purpose() AS job_purpose) = '${purpose}'::text)`;
const MANY = (...purposes) =>
  `(( SELECT app.job_purpose() AS job_purpose) = ANY ('{${purposes.join(",")}}'::text[]))`;
const row = (cmd, using_expr, check_expr, extra = {}) => ({
  schema: "app",
  tbl: "things",
  name: "things_p",
  cmd,
  permissive: true,
  using_expr,
  check_expr,
  ...extra,
});

test("a policy of the definer role expands to one line per table, command, purpose and check", () => {
  const cases = [
    ["a literal select", row("r", ONE("read_it"), null), ["app.things | select | read_it | false"]],
    [
      "an array select",
      row("r", MANY("a", "b"), null),
      ["app.things | select | a | false", "app.things | select | b | false"],
    ],
    ["a delete", row("d", ONE("drop_it"), null), ["app.things | delete | drop_it | false"]],
    [
      "a purpose named null, quoted by the array output",
      row("r", `(( SELECT app.job_purpose() AS job_purpose) = ANY ('{"null",a}'::text[]))`, null),
      ["app.things | select | null | false", "app.things | select | a | false"],
    ],
    [
      "a table of another schema keeps its schema",
      row("d", ONE("drop_it"), null, { schema: "auth" }),
      ["auth.things | delete | drop_it | false"],
    ],
    ["an insert reads its check", row("a", null, ONE("add_it")), ["app.things | insert | add_it | false"]],
    ["an update that repeats its purpose", row("w", ONE("p"), ONE("p")), ["app.things | update | p | true"]],
    ["an update with a check of false", row("w", ONE("p"), "false"), ["app.things | update | p | false"]],
    [
      "an array update keeps only the purposes of its check",
      row("w", MANY("a", "b"), MANY("a")),
      ["app.things | update | a | true", "app.things | update | b | false"],
    ],
    [
      "an update with no check reuses its using",
      row("w", ONE("p"), null),
      ["app.things | update | p | true"],
    ],
    [
      "a policy for all commands counts as four",
      row("*", ONE("p"), ONE("p")),
      [
        "app.things | select | p | false",
        "app.things | insert | p | false",
        "app.things | update | p | true",
        "app.things | delete | p | false",
      ],
    ],
  ];
  for (const [name, input, expected] of cases)
    assert.deepEqual(expandPolicy(input).sort(), expected.sort(), name);
});

test("a policy that does not test a purpose is reported, never skipped", () => {
  for (const input of [
    row("r", "true", null),
    row("r", `(( SELECT app.job_purpose() AS job_purpose) = 'Upper'::text)`, null),
    row("w", ONE("p"), "( id > 0)"),
  ]) {
    const [line, ...rest] = expandPolicy(input);
    assert.match(line, /^UNPARSED \| app\.things \| things_p \| /);
    assert.deepEqual(rest, []);
  }
});

test("the working tree must hold one merged policy per table and command", () => {
  const good = [
    row("r", MANY("a"), null, { name: "things_definer_select" }),
    row("w", MANY("a", "b"), "false", { name: "things_definer_update" }),
    row("a", null, MANY("a"), { name: "things_definer_insert" }),
  ];
  assert.deepEqual(shapeProblems(good), []);
  const cases = [
    ["a wrong name", { ...good[0], name: "things_a_select" }, "name"],
    ["a literal purpose", { ...good[0], using_expr: ONE("a") }, "array"],
    ["a restrictive policy", { ...good[0], permissive: false }, "permissive"],
    ["a select with a check", { ...good[0], check_expr: MANY("a") }, "check"],
    ["an update with no check", { ...good[1], check_expr: null }, "check"],
  ];
  for (const [name, bad, what] of cases) {
    assert.ok(
      shapeProblems([bad]).some((line) => line.endsWith(`| ${what}`)),
      name,
    );
  }
  const twice = shapeProblems([good[0], { ...good[0], name: "things_definer_select" }]);
  assert.ok(
    twice.some((line) => line.endsWith("| once")),
    "a second policy for one command",
  );
});

const SUM = "ab".repeat(32);
const REGISTRY_TABLE =
  "app.definer_purposes | r | shoutory_owner | shoutory_owner=arwdDxtm/shoutory_owner | f | f |  | p | d | heap | ";
const NEW_PROCEDURE = `app.rebuild_definer_policies(IN tbl text) | p | shoutory_owner | f | v | u | f | f | 100 | 0 | plpgsql | search_path=pg_catalog, pg_temp | shoutory_owner=X/shoutory_owner | IN tbl text |  | - |  | ${SUM} | 2070`;

test("the registry objects are left out of a comparison, and any change to one is still reported", () => {
  const cases = [
    ["the table as it is", { relations: { removed: [], added: [REGISTRY_TABLE] } }, {}],
    ["the new procedure whatever its body", { functions: { removed: [], added: [NEW_PROCEDURE] } }, {}],
    [
      "a table with one more privilege",
      {
        relations: { removed: [], added: [REGISTRY_TABLE.replace("arwdDxtm/", "arwdDxtm,shoutory_app=r/")] },
      },
      "reported",
    ],
    [
      "a procedure that another role may run",
      { functions: { removed: [], added: [NEW_PROCEDURE.replace("shoutory_owner=X/", "shoutory_app=X/")] } },
      "reported",
    ],
    [
      "the rows of the registry on the new side",
      { seed_rows: { removed: [], added: ["app.definer_purposes | 000000 | {}"] } },
      {},
    ],
    [
      "a registry row only the old side holds",
      { seed_rows: { removed: ["app.definer_purposes | 000000 | {}"], added: [] } },
      "reported",
    ],
    [
      "an unrelated line",
      { relations: { removed: [], added: [REGISTRY_TABLE.replace("definer_purposes", "other_table")] } },
      "reported",
    ],
  ];
  for (const [title, found, expected] of cases) {
    const kept = withoutRegistryObjects(found);
    if (expected === "reported") assert.deepEqual(Object.keys(kept).length, 1, title);
    else assert.deepEqual(kept, expected, title);
  }
});

const COMMIT = "0123456789abcdef0123456789abcdef01234567";

test("the run summary names the ref and commit and keeps the report inside a fence nothing in it can close", () => {
  const cases = [
    ["equal catalogs", {}, ["the catalogs are equal"], 3],
    [
      "one differing section",
      { relations: { removed: ["app.old_table"], added: ["app.new_table"] } },
      ["section relations: 1 only in the old set, 1 only in the working tree", "  - app.old_table"],
      3,
    ],
    [
      "a catalog line holding a run of backticks",
      { functions: { removed: [], added: ["app.f() | ```` | ``` x"] } },
      ["  + app.f() | ```` | ``` x"],
      5,
    ],
  ];
  for (const [title, found, lines, fence] of cases) {
    const text = summaryOf("main", COMMIT, found);
    const [heading, ...rest] = text.split("\n");
    assert.match(heading, /^## /, title);
    assert.ok(heading.includes("main") && heading.includes(COMMIT), `${title}: heading names ref and commit`);
    for (const line of lines) assert.ok(rest.includes(line), `${title}: holds ${line}`);
    const marks = rest.filter((line) => /^`{3,}$/.test(line));
    assert.deepEqual(marks, ["`".repeat(fence), "`".repeat(fence)], `${title}: one fence, opened and closed`);
  }
});
