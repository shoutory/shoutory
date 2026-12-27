import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const migrations = join(root, "packages/db/migrations");

// The states under which a definer's refusal reaches a person.
const REFUSAL_STATE = /^(SH4\d\d|53400|54000)$/;
const STRICT = /^'[a-z][a-z0-9_]*: [a-z][a-z0-9_]*'$/;
const RAISE = /RAISE\s+EXCEPTION\s+('(?:[^']|'')*')((?:[^;']|'(?:[^']|'')*')*);/g;
const FUNCTION = /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+app\.([a-z0-9_]+)/g;

// Guards and job functions may raise a sentence: no route reaches them, so nobody reads it. Each says why.
const SENTENCE_ALLOWED = {
  ledger_guard: "trigger; a move it refuses is a defect of the ledger's own functions",
  media_guard: "trigger; no route writes an original",
  operation_transition: "called by the ledger's functions and the worker only",
  operation_attempt_start: "the worker's step",
  media_derivative_put: "the media job",
  media_object_removed: "the media sweep",
  import_media_mark: "the import job",
  media_advance: "its sentences are the pipeline's; a person's refused move has its code",
  ledger_settled_guard: "trigger; its other message is a code",
  credential_put: "no route reaches it",
};

// These raise a name or a reason held in a variable, and every value it can hold is a literal at a caller or in the
// function itself.
const VARIABLE_ALLOWED = {
  permission_enter: "the caller names itself",
  permission_enter_any: "the caller names itself",
  tenancy_enter: "the caller names itself",
  sso_owner_guard: "the caller names itself",
  branding_org_guard: "the caller names itself",
  branding_logo_lock: "the caller names itself",
  invitation_join: "the reason is one of the invitation's three endings",
  organization_invitation_join: "the reason is one of the invitation's three endings",
  approval_finalize: "the reason is the window of an edit or a delete",
  portal_hold: "the reason is one of three literals",
};
const PARTLY_STRICT = /^'(%|[a-z][a-z0-9_]*): (%|[a-z][a-z0-9_]*)'$/;

function raisesOf(sql) {
  const starts = [...sql.matchAll(FUNCTION)].map((found) => ({ at: found.index, name: found[1] }));
  return [...sql.matchAll(RAISE)].flatMap((found) => {
    const state = /ERRCODE\s*=\s*'([0-9A-Z]{5})'/.exec(found[2])?.[1];
    if (state === undefined || !REFUSAL_STATE.test(state)) return [];
    const fn = starts.findLast((start) => start.at < found.index)?.name ?? "(none)";
    return [{ fn, state, message: found[1] }];
  });
}

const outsideForm = (sql) =>
  raisesOf(sql)
    .filter(({ fn, message }) => !STRICT.test(message) && !Object.hasOwn(SENTENCE_ALLOWED, fn))
    .filter(({ fn, message }) => !(Object.hasOwn(VARIABLE_ALLOWED, fn) && PARTLY_STRICT.test(message)))
    .map(({ fn, state, message }) => `${fn} ${state} ${message}`);

const inFunction = (raise) =>
  `CREATE FUNCTION app.planted() RETURNS void LANGUAGE plpgsql AS $$ BEGIN ${raise}; END $$;`;

for (const [label, raise] of [
  ["a sentence", "RAISE EXCEPTION 'planted: this cannot be done' USING ERRCODE = 'SH409'"],
  ["a format with a variable reason", "RAISE EXCEPTION 'planted: %', why USING ERRCODE = 'SH409'"],
  ["a format with a variable name", "RAISE EXCEPTION '%: refused', fname USING ERRCODE = '53400'"],
  ["a reason with no name", "RAISE EXCEPTION 'planted_reason' USING ERRCODE = 'SH403'"],
]) {
  test(`a planted refusal with ${label} is found`, () => {
    assert.equal(outsideForm(inFunction(raise)).length, 1);
  });
}

test("every refusal of the migrations is a name and a reason code", () => {
  const files = readdirSync(migrations).filter((file) => file.endsWith(".sql"));
  assert.ok(files.length >= 15, "the migrations were not found");
  const found = files.flatMap((file) => outsideForm(readFileSync(join(migrations, file), "utf8")));
  assert.deepEqual(found, []);
});
