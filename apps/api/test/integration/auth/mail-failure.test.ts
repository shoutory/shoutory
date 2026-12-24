import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Fixture, PASSWORD, startFixture } from "./harness.js";

let fx: Fixture;
beforeAll(async () => {
  fx = await startFixture();
});
afterAll(() => fx.close());

// What a client can compare: the status, the body without its request id, and the headers without the per-request ones.
async function shape(answer: Response) {
  const body = (await answer.json()) as { error: Record<string, unknown> };
  if (body.error) body.error.requestId = "x";
  const headers = [...answer.headers.entries()].filter(([name]) => !["x-request-id", "date"].includes(name));
  return { status: answer.status, body, headers };
}

// The requests that name an address and mail it something: an account nobody confirmed, a confirmed one, and none.
const ASKS = ["/api/auth/request-password-reset", "/api/auth/sign-in/magic-link"];
const [UNCONFIRMED, CONFIRMED, NOBODY] = [
  "asked-unconfirmed-1@example.test",
  "asked-confirmed-1@example.test",
  "asked-nobody-1@example.test",
];
const asked = async (path: string, email: string) => {
  const started = performance.now();
  const answer = await fx.request(path, { body: { email } });
  const ms = performance.now() - started;
  const { status, body, headers } = await shape(answer);
  // The link's nonce cookie is new each time, so only its presence is compared.
  const compared = headers.map(([name, value]) => [name, name === "set-cookie" ? "a cookie" : value]);
  return { shape: { status, body, headers: compared }, ms };
};

describe.each(ASKS)("%s", (path) => {
  beforeAll(async () => {
    await fx.request("/api/auth/sign-up/email", {
      body: { name: "T", email: UNCONFIRMED, password: PASSWORD },
    });
    await fx.signedIn(CONFIRMED);
  });

  it("takes at least the mail step's time for every address, and answers each alike", async () => {
    const answers = [];
    for (const email of [UNCONFIRMED, CONFIRMED, NOBODY]) answers.push(await asked(path, email));
    // A little under the floor: the timer and the clock that measures it round differently.
    for (const answer of answers) expect(answer.ms).toBeGreaterThan(490);
    for (const answer of answers) expect(answer.shape).toEqual(answers[0]?.shape);
  });

  it("answers as ever when the mail queue fails, and logs no address", async () => {
    await fx.admin(async (client) => {
      await client.query(
        `CREATE FUNCTION public.queue_down() RETURNS trigger LANGUAGE plpgsql AS
         $$ BEGIN RAISE EXCEPTION 'the outbox is down' USING ERRCODE = '57P03'; END $$;
         CREATE TRIGGER queue_down BEFORE INSERT ON app.email_outbox
         FOR EACH ROW EXECUTE FUNCTION public.queue_down()`,
      );
    });
    try {
      for (const email of [UNCONFIRMED, CONFIRMED, NOBODY]) {
        expect((await asked(path, email)).shape).toMatchObject({ status: 200, body: { status: true } });
      }
      const logs = fx.logged.join("");
      for (const secret of [UNCONFIRMED, CONFIRMED, NOBODY]) expect(logs).not.toContain(secret);
    } finally {
      await fx.admin((client) =>
        client.query("DROP TRIGGER queue_down ON app.email_outbox; DROP FUNCTION public.queue_down()"),
      );
    }
  });
});

describe("a mail queue that fails at sign-up", () => {
  it("a failing mail enqueue at sign-up answers 503 for a new and an existing email alike and logs no secret", async () => {
    const existing = "enqueue-existing-1@example.test";
    const fresh = "enqueue-new-1@example.test";
    await fx.request("/api/auth/sign-up/email", { body: { name: "T", email: existing, password: PASSWORD } });
    // The queue's table refuses every insert as an outage would (SQLSTATE 57P03).
    await fx.admin(async (client) => {
      await client.query(
        `CREATE FUNCTION public.outbox_down() RETURNS trigger LANGUAGE plpgsql AS
         $$ BEGIN RAISE EXCEPTION 'the outbox is down' USING ERRCODE = '57P03'; END $$`,
      );
      await client.query(
        `CREATE TRIGGER outbox_down BEFORE INSERT ON app.email_outbox
         FOR EACH ROW EXECUTE FUNCTION public.outbox_down()`,
      );
    });
    const send = (email: string) =>
      fx.request("/api/auth/sign-up/email", { body: { name: "T", email, password: PASSWORD } });
    const answerNew = await shape(await send(fresh));
    const answerExisting = await shape(await send(existing));
    expect(answerNew.status).toBe(503);
    expect(answerNew.body.error.code).toBe("service_unavailable");
    expect(answerExisting).toEqual(answerNew);
    const logs = fx.logged.join("");
    for (const secret of [existing, fresh, "token="]) expect(logs).not.toContain(secret);
  });
});
