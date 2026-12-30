import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { notificationHandlers } from "../../src/jobs/notifications.js";
import { ask, dataOf, orgAi, workspaceAi } from "../support/ai-world.js";
import {
  type Desk,
  freshDesk,
  KEY,
  run,
  startWritingWorld,
  type WritingWorld,
} from "../support/ai-writing-world.js";
import { leaks } from "../support/canary.js";

// Who hears that a provider no longer takes a stored key, and how often.
const TYPE = "ai.key_failing";
let w: WritingWorld;
beforeAll(async () => {
  w = await startWritingWorld();
}, 120_000);
beforeEach(() => w.provider.reset());
afterAll(() => w.fx.close());

const outboxOf = (desk: Desk) =>
  w.fx.admin(async (client) => {
    const found = await client.query(
      `SELECT id, type, payload, attempts, created_at::text AS "createdAt" FROM app.outbox
       WHERE workspace_id = $1 AND type = $2 ORDER BY created_at, id`,
      [desk.ws, TYPE],
    );
    return found.rows;
  });

/** What the worker does with the rows the run left. */
async function fanOut(desk: Desk): Promise<void> {
  const handle = notificationHandlers({ pool: w.fx.db.pool("worker") })[TYPE];
  const { signal } = new AbortController();
  for (const row of await outboxOf(desk)) await handle?.({ ...row, workspaceId: desk.ws }, signal);
}

const noticesOf = async (desk: Desk) => {
  await fanOut(desk);
  return w.fx.admin(async (client) => {
    const told = await client.query(
      `SELECT user_id, level, vars FROM app.notifications
       WHERE workspace_id = $1 AND kind = 'ai_key_failing' ORDER BY user_id`,
      [desk.ws],
    );
    const mailed = await client.query(
      `SELECT recipient, vars FROM app.email_outbox WHERE workspace_id = $1 AND template = 'ai_key_failing'`,
      [desk.ws],
    );
    return {
      people: told.rows.map((row) => row.user_id as string),
      levels: [...new Set(told.rows.map((row) => row.level as string))],
      mails: mailed.rowCount,
      kept: JSON.stringify([told.rows, mailed.rows]),
    };
  });
};

const managers = (desk: Desk) => [w.owner.id, desk.admin.id].sort();
const eachTimes = (desk: Desk, times: number) =>
  managers(desk)
    .flatMap((person) => Array<string>(times).fill(person))
    .sort();

/** A run that the provider answers with `status`; it must have reached the provider. */
async function refused(desk: Desk, status = 401): Promise<void> {
  const sent = w.provider.asked.length;
  w.provider.reply.status = status;
  expect((await run(w, desk)).ok).toBe(false);
  expect(w.provider.asked).toHaveLength(sent + 1);
}

describe("a stored key the provider rejects", () => {
  it("is told to those who manage settings, with nothing of the key", async () => {
    const desk = await freshDesk(w);
    const logged = w.fx.logged.length;
    await refused(desk);
    const told = await noticesOf(desk);
    expect([...told.people].sort()).toEqual(managers(desk));
    expect(told.levels).toEqual(["attention"]);
    expect(told.mails).toBe(2);
    const seen = [JSON.stringify(await outboxOf(desk)), told.kept, w.fx.logged.slice(logged).join("")];
    expect(leaks(seen.join("\n"), [KEY])).toEqual([]);
  });

  it("raises nothing for a 403, which may refuse a model and not the key", async () => {
    const desk = await freshDesk(w);
    await refused(desk, 403);
    expect(await outboxOf(desk)).toEqual([]);
    expect((await noticesOf(desk)).people).toEqual([]);
  });

  it("raises nothing for the key's test or the list of models, whose answer is on the screen", async () => {
    const desk = await freshDesk(w);
    w.provider.reply.status = 401;
    const listed = w.provider.listed.length;
    const base = workspaceAi(desk.ws);
    const tested = await ask(w, w.owner, "POST", `${base}/keys/test`, { key_id: desk.key });
    const models = await ask(w, w.owner, "POST", `${base}/models`, {
      provider: "openai_compatible",
      server_id: w.server,
    });
    for (const answer of [tested, models]) expect((await dataOf(answer)).verdict).not.toBe("ok");
    expect(w.provider.listed).toHaveLength(listed + 2);
    expect(await outboxOf(desk)).toEqual([]);
    expect((await noticesOf(desk)).people).toEqual([]);
  });
});

describe("a key replaced after it was refused", () => {
  it("tells nobody of a key replaced before the worker heard of it", async () => {
    const desk = await freshDesk(w);
    await refused(desk);
    const replaced = await ask(w, w.owner, "PUT", `${workspaceAi(desk.ws)}/keys/${desk.key}`, {
      key: "ai-key-canary-0072",
    });
    expect(replaced.status).toBe(204);
    expect(await outboxOf(desk)).toHaveLength(1);
    expect((await noticesOf(desk)).people).toEqual([]);
  });
});

describe("how often a refused key is told", () => {
  it("is told once for the same key, however often it is refused", async () => {
    const desk = await freshDesk(w);
    for (let time = 0; time < 3; time += 1) await refused(desk);
    expect((await noticesOf(desk)).people.sort()).toEqual(eachTimes(desk, 1));
  });

  it("is told again when a replaced key is refused too", async () => {
    const desk = await freshDesk(w);
    await refused(desk);
    await fanOut(desk);
    const replaced = await ask(w, w.owner, "PUT", `${workspaceAi(desk.ws)}/keys/${desk.key}`, {
      key: "ai-key-canary-0072",
    });
    expect(replaced.status).toBe(204);
    await refused(desk);
    await refused(desk);
    expect((await noticesOf(desk)).people.sort()).toEqual(eachTimes(desk, 2));
  });

  it("is told once when two calls are refused at the same moment", async () => {
    const desk = await freshDesk(w);
    w.provider.reply.status = 401;
    const sent = w.provider.asked.length;
    const answerNow = w.provider.hold();
    let answered = 0;
    const both = [run(w, desk), run(w, desk)].map((one) =>
      one.then((answer) => {
        answered += 1;
        return answer;
      }),
    );
    await expect
      .poll(() => answered > 0 || w.provider.asked.length === sent + 2, { timeout: 4_000 })
      .toBe(true);
    expect(answered, "a run ended before the provider answered").toBe(0);
    await w.fx.admin(async (holder) => {
      // No notice can be written while this is held, so both refusals meet inside their writes.
      await holder.query("BEGIN; LOCK TABLE app.outbox IN EXCLUSIVE MODE");
      try {
        answerNow();
        await expect
          .poll(
            async () => {
              const waiting = await w.fx.admin(async (client) => {
                const found = await client.query(
                  `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()
                     AND wait_event_type = 'Lock'`,
                );
                return found.rowCount ?? 0;
              });
              return waiting + answered;
            },
            { timeout: 10_000 },
          )
          .toBe(2);
      } finally {
        await holder.query("COMMIT");
      }
    });
    for (const answer of await Promise.all(both)) expect(answer.ok).toBe(false);
    expect((await noticesOf(desk)).people.sort()).toEqual(eachTimes(desk, 1));
  });
});

describe("a rejected key of the organization", () => {
  it("of the organization is told in each workspace it serves, at that workspace's own call", async () => {
    const saved = await ask(w, w.owner, "POST", `${orgAi(w.org)}/keys`, {
      provider: "openai_compatible",
      server_id: w.server,
      label: "shared",
      key: KEY,
    });
    expect(saved.status).toBe(201);
    const orgKey = (await dataOf(saved)).id as string;
    const first = await freshDesk(w, { orgKey });
    const second = await freshDesk(w, { orgKey });
    await refused(first);
    expect((await noticesOf(first)).people.sort()).toEqual(managers(first));
    expect((await noticesOf(second)).people).toEqual([]);
    await refused(second);
    expect((await noticesOf(second)).people.sort()).toEqual(managers(second));
  });
});
