import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dataOf } from "../support/ai-world.js";
import {
  callsOf,
  claimsOf,
  type Desk,
  freshDesk,
  reasonOf,
  run,
  runBody,
  startWritingWorld,
  type WritingWorld,
} from "../support/ai-writing-world.js";

// One request id, one paid answer: what a repeat is told in each state the first one can be in.
let w: WritingWorld;
beforeAll(async () => {
  w = await startWritingWorld();
}, 120_000);
beforeEach(() => w.provider.reset());
afterAll(() => w.fx.close());

const sentSince = (start: number) => w.provider.asked.length - start;
const statesOf = async (desk: Desk) => (await callsOf(w, desk.ws)).map((call) => call.state);

const fillCap = (desk: Desk) =>
  w.fx.admin((client) =>
    client.query(
      // The day before and after as well, so the date may turn during the test.
      `INSERT INTO app.ai_workspace_counters (workspace_id, day, credits_used)
       SELECT $1, (now() AT TIME ZONE 'UTC')::date + d, 5000000 FROM generate_series(-1, 1) AS d`,
      [desk.ws],
    ),
  );
const emptyCap = (desk: Desk) =>
  w.fx.admin((client) =>
    client.query("DELETE FROM app.ai_workspace_counters WHERE workspace_id = $1", [desk.ws]),
  );

interface State {
  readonly title: string;
  /** Sends the first request and leaves its claim in the state; what it returns ends what is still under way. */
  readonly arrange: (desk: Desk, body: object) => Promise<() => Promise<unknown>>;
  /** What the repeat is told: the answer, or the reason it gets none. */
  readonly told: "an answer" | "ai_still_running" | "ai_answer_lost";
  readonly calls: string[];
  /** Requests the provider got for the two sends together. */
  readonly requests: number;
}

const done = async () => undefined;

const STATES: State[] = [
  {
    title: "no call row: the first was refused before its start",
    arrange: async (desk, body) => {
      await fillCap(desk);
      expect(await reasonOf(await run(w, desk, body))).toBe("ai_credit_cap_reached");
      await emptyCap(desk);
      return done;
    },
    told: "an answer",
    calls: ["booked"],
    requests: 1,
  },
  {
    title: "released: the provider refused the first",
    arrange: async (desk, body) => {
      w.provider.reply.status = 400;
      expect((await run(w, desk, body)).ok).toBe(false);
      w.provider.reset();
      return done;
    },
    told: "an answer",
    calls: ["released", "booked"],
    requests: 2,
  },
  {
    title: "open: the first is still with the provider",
    arrange: async (desk, body) => {
      const start = w.provider.asked.length;
      const answerNow = w.provider.hold();
      let ended: number | undefined;
      const first = run(w, desk, body).then((answer) => {
        ended = answer.status;
        return answer;
      });
      await expect.poll(() => ended !== undefined || sentSince(start) === 1, { timeout: 4_000 }).toBe(true);
      expect(ended, "the first request ended before the provider answered").toBeUndefined();
      return async () => {
        answerNow();
        expect((await first).status).toBe(200);
      };
    },
    told: "ai_still_running",
    calls: ["open"],
    requests: 1,
  },
  {
    title: "settled with an answer",
    arrange: async (desk, body) => {
      expect((await run(w, desk, body)).status).toBe(200);
      w.provider.reply.text = "another suggestion";
      return done;
    },
    told: "an answer",
    calls: ["booked"],
    requests: 1,
  },
  {
    title: "settled without an answer: the first was cut off and counted",
    arrange: async (desk, body) => {
      w.provider.reply.status = 500;
      expect((await run(w, desk, body)).ok).toBe(false);
      w.provider.reset();
      return done;
    },
    told: "ai_answer_lost",
    calls: ["booked"],
    requests: 1,
  },
];

describe("each outcome of the claim", () => {
  it.each(STATES)("$title", async (state) => {
    const desk = await freshDesk(w);
    const body = runBody(desk);
    const start = w.provider.asked.length;
    const finish = await state.arrange(desk, body);
    const repeat = await run(w, desk, body);
    if (state.told === "an answer") {
      expect(repeat.status).toBe(200);
      expect((await dataOf(repeat)).text).toBe("a suggestion");
    } else {
      expect(await reasonOf(repeat)).toBe(state.told);
    }
    expect(await statesOf(desk)).toEqual(state.calls);
    expect(sentSince(start)).toBe(state.requests);
    expect(await claimsOf(w, desk.ws)).toHaveLength(1);
    await finish();
  });

  it("gives the same answer and the same id twice, and a new id asks again", async () => {
    const desk = await freshDesk(w);
    const body = runBody(desk);
    const start = w.provider.asked.length;
    const first = await run(w, desk, body);
    expect(first.status).toBe(200);
    expect(await dataOf(await run(w, desk, body))).toEqual(await dataOf(first));
    expect((await run(w, desk)).status).toBe(200);
    expect(sentSince(start)).toBe(2);
  });

  it("says again that a cut answer was cut", async () => {
    const desk = await freshDesk(w);
    const body = runBody(desk);
    w.provider.reply.finish = "length";
    for (const _time of ["first", "repeat"]) {
      const answer = await run(w, desk, body);
      expect(answer.status).toBe(200);
      expect((await dataOf(answer)).state).toBe("cut");
    }
    expect(await statesOf(desk)).toEqual(["booked"]);
  });
});

describe("a request id that was used", () => {
  it("is refused with another prompt, and nothing is sent for it", async () => {
    const desk = await freshDesk(w);
    const body = runBody(desk);
    expect((await run(w, desk, body)).status).toBe(200);
    const start = w.provider.asked.length;
    const other = await run(w, desk, { ...body, text: "another text" });
    expect(await reasonOf(other)).toBe("ai_request_reused");
    expect(sentSince(start)).toBe(0);
    expect(await statesOf(desk)).toEqual(["booked"]);
  });
});

/**
 * Holds the table of prices, which a run reads after its claim and before its start, so that a request is stopped
 * between the two for as long as the test needs.
 */
async function withStartHeld<T>(during: (waiting: () => Promise<number>) => Promise<T>): Promise<T> {
  return w.fx.admin(async (holder) => {
    await holder.query("BEGIN; LOCK TABLE app.ai_model_profiles IN ACCESS EXCLUSIVE MODE");
    const waiting = () =>
      w.fx.admin(async (client) => {
        const found = await client.query(
          "SELECT 1 FROM pg_locks WHERE relation = 'app.ai_model_profiles'::regclass AND NOT granted",
        );
        return found.rowCount ?? 0;
      });
    try {
      return await during(waiting);
    } finally {
      await holder.query("COMMIT");
    }
  });
}

const callIdOf = async (desk: Desk, request: string) =>
  (await claimsOf(w, desk.ws)).find((claim) => claim.client_request_id === request)?.ai_call_id;

describe("two repeats of one request, the second taking the claim before the first has started", () => {
  // Twenty rounds of two requests each do not fit the time of a single request.
  it("start one call, 20 times", { timeout: 30_000 }, async () => {
    const desk = await freshDesk(w);
    for (let round = 0; round < 20; round += 1) {
      const body = runBody(desk);
      const [start, calls] = [w.provider.asked.length, (await callsOf(w, desk.ws)).length];
      const both = await withStartHeld(async (waiting) => {
        let ended = 0;
        const send = () =>
          run(w, desk, body).then((answer) => {
            ended += 1;
            return answer;
          });
        const stopped = async (count: number) => {
          await expect
            .poll(async () => ended > 0 || (await waiting()) === count, { timeout: 4_000 })
            .toBe(true);
          expect(ended, "a request ended before it reached its start").toBe(0);
        };
        const first = send();
        await stopped(1);
        const claimed = await callIdOf(desk, body.request_id);
        expect(claimed).toEqual(expect.any(String));
        const second = send();
        await stopped(2);
        expect(await callIdOf(desk, body.request_id)).not.toBe(claimed);
        return [first, second];
      });
      const [first, second] = await Promise.all(both);
      // The first no longer holds the claim, so the second is the one call.
      expect([first?.ok, second?.status], `round ${round}`).toEqual([false, 200]);
      expect(first?.status, `round ${round}`).toBeLessThan(500);
      expect(sentSince(start), `round ${round}`).toBe(1);
      const made = (await callsOf(w, desk.ws)).slice(calls);
      expect(made.map((call) => call.id)).toEqual([await callIdOf(desk, body.request_id)]);
    }
  });
});

/** Holds the day's counter, which a start moves last, so that a request is stopped inside its start. */
async function withCounterHeld(desk: Desk, during: (waiting: () => Promise<number>) => Promise<void>) {
  await w.fx.admin(async (holder) => {
    await holder.query("BEGIN");
    await holder.query("SELECT 1 FROM app.ai_workspace_counters WHERE workspace_id = $1 FOR UPDATE", [
      desk.ws,
    ]);
    const waiting = () =>
      w.fx.admin(async (client) => {
        const found = await client.query(
          `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()
             AND wait_event_type = 'Lock'`,
        );
        return found.rowCount ?? 0;
      });
    try {
      await during(waiting);
    } finally {
      await holder.query("COMMIT");
    }
  });
}

describe("a repeat that arrives while the first is inside its start", () => {
  it("is told that the request is still running, 20 times", { timeout: 30_000 }, async () => {
    const desk = await freshDesk(w);
    await w.fx.admin((client) =>
      client.query(
        // The day before and after as well, so the date may turn during the test.
        `INSERT INTO app.ai_workspace_counters (workspace_id, day)
         SELECT $1, (now() AT TIME ZONE 'UTC')::date + d FROM generate_series(-1, 1) AS d`,
        [desk.ws],
      ),
    );
    for (let round = 0; round < 20; round += 1) {
      const body = runBody(desk);
      const start = w.provider.asked.length;
      const answerNow = w.provider.hold();
      let ended = 0;
      const send = () =>
        run(w, desk, body).then((answer) => {
          ended += 1;
          return answer;
        });
      const sent: Promise<Response>[] = [];
      await withCounterHeld(desk, async (waiting) => {
        for (const count of [1, 2]) {
          sent.push(send());
          await expect
            .poll(async () => ended > 0 || (await waiting()) === count, { timeout: 4_000 })
            .toBe(true);
          expect(ended, "a request ended while the first was held").toBe(0);
        }
      });
      const [first, second] = sent as [Promise<Response>, Promise<Response>];
      // The second is told while the provider still has the first.
      expect(await reasonOf(await second), `round ${round}`).toBe("ai_still_running");
      answerNow();
      expect((await first).status, `round ${round}`).toBe(200);
      expect(sentSince(start), `round ${round}`).toBe(1);
    }
    expect(await statesOf(desk)).toEqual(Array(20).fill("booked"));
  });
});
