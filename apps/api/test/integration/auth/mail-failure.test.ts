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

// Runs `during` while the mail queue's table does `onInsert` for each row, then lifts the fault again.
async function withQueueFault<T>(onInsert: string, during: () => Promise<T>): Promise<T> {
  await fx.admin((client) =>
    client.query(
      `CREATE FUNCTION public.queue_fault() RETURNS trigger LANGUAGE plpgsql AS
       $$ BEGIN ${onInsert}; RETURN NEW; END $$;
       CREATE TRIGGER queue_fault BEFORE INSERT ON app.email_outbox
       FOR EACH ROW EXECUTE FUNCTION public.queue_fault()`,
    ),
  );
  try {
    return await during();
  } finally {
    await fx.admin((client) =>
      client.query("DROP TRIGGER queue_fault ON app.email_outbox; DROP FUNCTION public.queue_fault()"),
    );
  }
}
// The queue's table refuses every insert as an outage would (SQLSTATE 57P03).
const OUTAGE = "RAISE EXCEPTION 'the outbox is down' USING ERRCODE = '57P03'";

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
    await withQueueFault(OUTAGE, async () => {
      for (const email of [UNCONFIRMED, CONFIRMED, NOBODY]) {
        expect((await asked(path, email)).shape).toMatchObject({ status: 200, body: { status: true } });
      }
    });
    const logs = fx.logged.join("");
    for (const secret of [UNCONFIRMED, CONFIRMED, NOBODY]) expect(logs).not.toContain(secret);
  });
});

const signUp = (email: string) =>
  fx.request("/api/auth/sign-up/email", { body: { name: "T", email, password: PASSWORD } });

const ACCOUNT_ROW = `SELECT u.email_verified AS verified FROM auth."user" AS u
  JOIN auth.account AS a ON a.user_id = u.id AND a.provider_id = 'credential' WHERE u.email = $1`;

describe("what a mail queue failure leaves behind", () => {
  it("keeps the new account unconfirmed, and asking for the mail again later queues it", async () => {
    const email = "enqueue-kept-1@example.test";
    await withQueueFault(OUTAGE, () => signUp(email));
    const rows = await fx.admin(async (client) => (await client.query(ACCOUNT_ROW, [email])).rows);
    expect(rows).toEqual([{ verified: false }]);
    expect(await fx.mailCount(email)).toBe(0);
    const again = await fx.request("/api/auth/send-verification-email", {
      body: { email, password: PASSWORD },
    });
    expect(again.status).toBe(200);
    expect((await fx.mails(email)).map((mail) => mail.template)).toEqual(["verify_email"]);
  });

  it("answers 503 only to the sign-up whose own mail failed, not to one running beside it", async () => {
    const [failing, passing] = ["enqueue-beside-1@example.test", "enqueue-beside-2@example.test"];
    // The passing sign-up's mail is held in the queue while the other one fails.
    const onInsert = `IF NEW.recipient = '${failing}' THEN ${OUTAGE};
      ELSE PERFORM pg_sleep(0.5); END IF`;
    const [failed, passed] = await withQueueFault(onInsert, () =>
      Promise.all([signUp(failing), signUp(passing)]),
    );
    expect([failed.status, passed.status]).toEqual([503, 200]);
    expect((await fx.mails(passing)).map((mail) => mail.template)).toEqual(["verify_email"]);
    const logs = fx.logged.join("");
    for (const secret of [failing, passing, "token="]) expect(logs).not.toContain(secret);
  });

  // Outside a sign-up: asking again answers every address alike, and a change of address says it did not happen.
  it.each([
    {
      name: "asking for the confirmation mail again",
      email: "enqueue-resend-1@example.test",
      ask: async (email: string) => {
        await signUp(email);
        return () => fx.request("/api/auth/send-verification-email", { body: { email, password: PASSWORD } });
      },
      answer: { status: 200, body: { status: true } },
    },
    {
      name: "asking to change the address",
      email: "enqueue-change-1@example.test",
      ask: async (email: string) => {
        const cookie = await fx.signedIn(email);
        const body = { newEmail: "enqueue-change-2@example.test" };
        return () => fx.request("/api/auth/email-change", { body, headers: { cookie } });
      },
      answer: { status: 503, body: { error: { code: "service_unavailable" } } },
    },
  ])("$name answers $answer.status when the mail cannot be queued", async ({ email, ask, answer }) => {
    const send = await ask(email);
    const before = fx.logged.length;
    const got = await withQueueFault(OUTAGE, async () => shape(await send()));
    expect(got).toMatchObject(answer);
    // An answer of 200 alone would also pass with no mail tried.
    expect(fx.logged.slice(before).join("")).toContain("the outbox is down");
    expect(fx.logged.join("")).not.toContain(email);
  });
});

describe("a mail queue that fails at sign-up", () => {
  it("a failing mail enqueue at sign-up answers 503 for a new and an existing email alike and logs no secret", async () => {
    const existing = "enqueue-existing-1@example.test";
    const fresh = "enqueue-new-1@example.test";
    await fx.request("/api/auth/sign-up/email", { body: { name: "T", email: existing, password: PASSWORD } });
    const [answerNew, answerExisting] = await withQueueFault(OUTAGE, async () => [
      await shape(await signUp(fresh)),
      await shape(await signUp(existing)),
    ]);
    expect(answerNew.status).toBe(503);
    expect(answerNew.body.error.code).toBe("service_unavailable");
    expect(answerExisting).toEqual(answerNew);
    const logs = fx.logged.join("");
    for (const secret of [existing, fresh, "token="]) expect(logs).not.toContain(secret);
  });
});
