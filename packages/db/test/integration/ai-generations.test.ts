import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { approvalDb } from "../support/approval-db.js";
import { freshWorkspace, seat } from "../support/approval-seed.js";
import { U } from "../support/members-seed.js";

const t = approvalDb();

const TEXT = "an accepted answer";
const FACTS_OF = "SELECT * FROM app.ai_generation_facts($1, $2::text[], $3::uuid[])";

// One accepted answer of the editor, with the AI call it came from, in a workspace of its own.
async function answered() {
  return t.admin(async (admin) => {
    const ws = await freshWorkspace(admin);
    const other = await freshWorkspace(admin);
    const call = randomUUID();
    await admin.query(
      `INSERT INTO app.ai_calls (id, organization_id, workspace_id, key_source, principal_id, purpose,
         provider_kind, model, day, state, reserved_credits, lease_until)
       SELECT $1, organization_id, id, 'workspace', $3, 'rewrite', 'openai', 'model-1', current_date, 'booked', 0,
         now() FROM app.workspaces WHERE id = $2`,
      [call, ws, U.editor],
    );
    const id = randomUUID();
    await admin.query(
      `INSERT INTO app.ai_generations (id, workspace_id, principal_id, ai_call_id, purpose, client_request_id,
         prompt_hash, output, accepted, accepted_by)
       VALUES ($1, $2, $3, $4, 'rewrite', $5, sha256('prompt'), $6, true, $3)`,
      [id, ws, U.editor, call, randomUUID(), TEXT],
    );
    return { ws, other, id };
  });
}

describe("writing the answer of a request", () => {
  // The write is tried again where the database's answer to it was lost, though it had been committed.
  it("holds when the same answer is written again, and refuses another", async () => {
    const ws = await t.admin(freshWorkspace);
    const [request, call] = [randomUUID(), randomUUID()];
    const me = seat(U.editor, ws);
    const claim = "SELECT app.ai_generation_claim($1, $2, $3, 'rewrite', sha256('prompt'))";
    expect((await t.exec(me, claim, [ws, request, call])).error).toBeUndefined();
    const settle = (text: string) =>
      t.exec(me, "SELECT app.ai_generation_settle($1, $2, $3, $4, 'stop') AS kept", [
        ws,
        request,
        call,
        text,
      ]);
    expect((await settle(TEXT)).rows).toEqual([{ kept: true }]);
    expect((await settle(TEXT)).rows).toEqual([{ kept: true }]);
    expect((await settle("another answer")).rows).toEqual([{ kept: false }]);
  });
});

describe("who sees an AI answer", () => {
  it("lets no role read the table, not even the person who asked", async () => {
    const made = await answered();
    const read = await t.exec(seat(U.editor, made.ws), "SELECT * FROM app.ai_generations WHERE id = $1", [
      made.id,
    ]);
    expect(read.error?.code).toBe("42501");
  });

  it("tells an editor which ids are kept and whether every part is an answer, and never the answer", async () => {
    const made = await answered();
    const ask = [made.ws, [TEXT], [made.id, randomUUID()]];
    const colleague = await t.exec(seat(U.admin, made.ws), FACTS_OF, ask);
    const edited = await t.exec(seat(U.admin, made.ws), FACTS_OF, [made.ws, [TEXT, "by hand"], [made.id]]);
    const viewer = await t.exec(seat(U.viewer, made.ws), FACTS_OF, ask);
    const across = await t.exec(seat(U.editor, made.other), FACTS_OF, [made.other, [TEXT], [made.id]]);
    expect(colleague.rows).toEqual([{ known: [made.id], every_part: true }]);
    expect(edited.rows).toEqual([{ known: [made.id], every_part: false }]);
    expect(viewer.error?.code).toBe("42501");
    expect(across.rows).toEqual([{ known: [], every_part: false }]);
  });
});
