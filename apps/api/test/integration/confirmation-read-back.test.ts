import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { confirmationHandler } from "../../src/jobs/confirmation-read-back.js";
import { createLogger } from "../../src/logging/logger.js";
import { leaks } from "../support/canary.js";
import {
  admin,
  type Env,
  logger,
  makeEnv,
  newWorkspace,
  plant,
  READ_BACK_ONLY,
  rows,
  useDispatchEnv,
  workerPool,
} from "../support/ledger-dispatch-env.js";

useDispatchEnv();

const READ = "GET /v1/posts/:id";
function reads() {
  const seen = { count: 0 };
  return {
    seen,
    before: (route: string) => {
      if (route === READ) seen.count += 1;
    },
  };
}

// A second workspace of the organization the first one belongs to.
async function sameOrganization(workspace: string): Promise<string> {
  const made = randomUUID();
  await admin((client) =>
    client.query(
      "INSERT INTO app.workspaces (id, organization_id, name, slug) SELECT $1, organization_id, 'ls2', $2 FROM app.workspaces WHERE id = $3",
      [made, `ls2-${made}`, workspace],
    ),
  );
  return made;
}

async function remote(e: Env): Promise<string> {
  const made = await fetch(`${e.sim.url}/v1/posts`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "confirm me" }),
  });
  return ((await made.json()) as { id: string }).id;
}

// A publish operation that has published with a receipt and holds the remote id of a post the simulator has.
async function published(e: Env, workspace: string, externalId?: string, token?: string): Promise<string> {
  const id = await plant(e, {
    state: "published",
    effect: "confirmed",
    workspace,
    ...(token === undefined ? {} : { token }),
  });
  const remoteId = externalId ?? (await remote(e));
  await admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query("UPDATE app.operations SET external_id = $2, settled_at = now() WHERE id = $1", [
      id,
      remoteId,
    ]);
    await client.query("COMMIT");
  });
  return id;
}

const handlerOf = (e: Env, log = logger) =>
  confirmationHandler({
    pool: workerPool(),
    logger: log,
    registry: e.registry,
    adapters: e.adapters,
    fetchFor: e.fetchFor,
    credentials: e.credentials,
  });
const eventOf = (operation: string, workspace: string, kind = "published") => ({
  id: randomUUID(),
  type: `operation.${kind}`,
  workspaceId: workspace,
  payload: { operation_id: operation, from: "dispatching", to: kind },
  attempts: 1,
  createdAt: new Date().toISOString(),
});
const signal = () => new AbortController().signal;

const confirmed = (operation: string) =>
  rows(
    `SELECT kind, level, outcome_kind, external_id FROM app.operation_evidence
      WHERE operation_id = $1 AND level = 'read_back'`,
    [operation],
  );
const stateOf = async (operation: string) =>
  (
    await rows(
      `SELECT state, effect, (SELECT count(*)::int FROM app.operation_attempts a WHERE a.operation_id = o.id) AS attempts
         FROM app.operations o WHERE o.id = $1`,
      [operation],
    )
  )[0];
const derivedRows = async (workspace: string) => {
  const [row] = await admin((client) =>
    client.query(
      `SELECT c.operation_id FROM app.confirmed_publishes(
         (SELECT organization_id FROM app.workspaces WHERE id = $1)) AS c
        ORDER BY c.confirmed_at, c.evidence_id LIMIT 1`,
      [workspace],
    ),
  ).then((answer) => answer.rows);
  return { rows: row === undefined ? [] : [row] };
};

describe("the confirmation read-back job", () => {
  it("runs once for an organization's first published operation, adds read_back evidence with no state move, never creates, and a redelivery adds no second row", async () => {
    const counted = reads();
    const e = await makeEnv({ before: counted.before });
    try {
      const workspace = await newWorkspace();
      const op = await published(e, workspace);
      const created = e.commits.count;
      const handle = handlerOf(e);
      await handle(eventOf(op, workspace), signal());
      expect(await confirmed(op)).toEqual([
        { kind: "verified", level: "read_back", outcome_kind: "post", external_id: expect.any(String) },
      ]);
      expect(await stateOf(op)).toEqual({ state: "published", effect: "confirmed", attempts: 0 });
      await handle(eventOf(op, workspace), signal());
      expect((await confirmed(op)).length).toBe(1);
      expect(counted.seen.count).toBe(1);
      expect(e.commits.count).toBe(created);
      expect((await derivedRows(workspace)).rows).toHaveLength(1);
    } finally {
      await e.close();
    }
  }, 30_000);

  it("never reads a provider whose manifest cannot read back", async () => {
    const counted = reads();
    const e = await makeEnv({ before: counted.before, manifest: { readBackMode: "E", ...READ_BACK_ONLY } });
    try {
      const workspace = await newWorkspace();
      const op = await published(e, workspace);
      await handlerOf(e)(eventOf(op, workspace), signal());
      expect([await confirmed(op), counted.seen.count]).toEqual([[], 0]);
    } finally {
      await e.close();
    }
  }, 30_000);
});

describe("the confirmation read-back job: who is a candidate", () => {
  it("starts nothing for an organization that already has a confirmed-post read-back", async () => {
    const counted = reads();
    const e = await makeEnv({ before: counted.before });
    try {
      const workspace = await newWorkspace();
      const [first, second] = [await published(e, workspace), await published(e, workspace)];
      await handlerOf(e)(eventOf(first, workspace), signal());
      await handlerOf(e)(eventOf(second, workspace), signal());
      expect([(await confirmed(first)).length, (await confirmed(second)).length, counted.seen.count]).toEqual(
        [1, 0, 1],
      );
    } finally {
      await e.close();
    }
  }, 30_000);

  it("starts nothing for an edit or a delete that published", async () => {
    const counted = reads();
    const e = await makeEnv({ before: counted.before });
    try {
      const workspace = await newWorkspace();
      for (const kind of ["edit", "delete"] as const) {
        const target = await remote(e);
        const op = await plant(e, { workspace, action: { kind, externalId: target } });
        await handlerOf(e)(eventOf(op, workspace), signal());
        expect(await confirmed(op)).toEqual([]);
      }
      expect(counted.seen.count).toBe(0);
    } finally {
      await e.close();
    }
  }, 30_000);
});

describe("the confirmation read-back job: redelivery after a crash between the read and the acknowledgement", () => {
  it("records nothing, reads nothing and ends the event when evidence for the operation already exists", async () => {
    const counted = reads();
    const e = await makeEnv({ before: counted.before });
    try {
      const workspace = await newWorkspace();
      const op = await published(e, workspace);
      await admin((client) =>
        client.query(
          `INSERT INTO app.operation_evidence (workspace_id, operation_id, kind, level, outcome_kind, external_id, source)
           VALUES ($1, $2, 'verified', 'read_back', 'post', 'remote-before-the-crash', 'adapter')`,
          [workspace, op],
        ),
      );
      await handlerOf(e)(eventOf(op, workspace), signal());
      expect([(await confirmed(op)).length, counted.seen.count]).toEqual([1, 0]);
    } finally {
      await e.close();
    }
  }, 30_000);
});

describe("the confirmation read-back job: providers and workspaces", () => {
  it("is confirmed by the read-back provider when a provider with no read-back published first", async () => {
    const [counted, countedE] = [reads(), reads()];
    const [reader, blind] = [
      await makeEnv({ before: counted.before }),
      await makeEnv({ before: countedE.before, manifest: { readBackMode: "E", ...READ_BACK_ONLY } }),
    ];
    try {
      const workspace = await newWorkspace();
      const first = await published(blind, workspace);
      const second = await published(reader, workspace);
      await handlerOf(blind)(eventOf(first, workspace), signal());
      expect((await derivedRows(workspace)).rows).toEqual([]);
      await handlerOf(reader)(eventOf(second, workspace), signal());
      expect([(await confirmed(first)).length, (await confirmed(second)).length]).toEqual([0, 1]);
      expect((await derivedRows(workspace)).rows[0]).toMatchObject({ operation_id: second });
    } finally {
      await Promise.all([reader.close(), blind.close()]);
    }
  }, 30_000);

  it("opens only the operation's own workspace credentials: an event naming a foreign workspace is refused", async () => {
    const counted = reads();
    const e = await makeEnv({ before: counted.before });
    try {
      const [mine, foreign] = [await newWorkspace(), await newWorkspace()];
      const op = await published(e, mine);
      await handlerOf(e)(eventOf(op, foreign), signal()).catch(() => undefined);
      expect([await confirmed(op), counted.seen.count]).toEqual([[], 0]);
    } finally {
      await e.close();
    }
  }, 30_000);
});

describe("the confirmation read-back job: a read that gives no answer", () => {
  const TOKEN = "confirm-read-credential-1";
  // [case, how the provider answers the read, whether the post is on the provider, whether a retry then confirms]
  const NO_ANSWER: [string, (e: Env) => void, boolean, boolean][] = [
    ["a 429", (e) => e.sim.arm("readBack", { kind: "respond", status: 429, retryAfter: "1" }), true, true],
    ["a 401", (e) => e.sim.arm("readBack", { kind: "respond", status: 401 }), true, true],
    ["an absent post", () => undefined, false, false],
  ];
  it.each(NO_ANSWER)(
    "%s adds no evidence, keeps the operation published, records no attempt, invents no unknown state, fails the event for redelivery and writes no credential to the log or the error",
    async (_name, arm, present, retried) => {
      const e = await makeEnv();
      const lines: string[] = [];
      const log = createLogger({ secrets: [], stream: { write: (line: string) => void lines.push(line) } });
      try {
        const workspace = await newWorkspace();
        const op = await published(e, workspace, present ? undefined : "post-that-is-not-there", TOKEN);
        arm(e);
        const failure = await handlerOf(e, log)(eventOf(op, workspace), signal()).then(
          () => new Error("the handler resolved"),
          (error: unknown) => error,
        );
        expect(failure).toBeInstanceOf(Error);
        expect((failure as Error).message).not.toBe("the handler resolved");
        expect(leaks([...lines, String((failure as Error).message)].join("\n"), [TOKEN])).toEqual([]);
        expect(await confirmed(op)).toEqual([]);
        expect(await stateOf(op)).toEqual({ state: "published", effect: "confirmed", attempts: 0 });
        if (retried) {
          await handlerOf(e)(eventOf(op, workspace), signal());
          expect((await confirmed(op)).length).toBe(1);
        }
      } finally {
        await e.close();
      }
    },
    30_000,
  );
});

describe("the confirmation read-back job: concurrency", () => {
  it("ends two concurrent events of one organization with one derived event and at most one read-back per operation", async () => {
    const e = await makeEnv();
    try {
      const first = await newWorkspace();
      const second = await sameOrganization(first);
      const [a, b] = [await published(e, first), await published(e, second)];
      const handle = handlerOf(e);
      await Promise.all([handle(eventOf(a, first), signal()), handle(eventOf(b, second), signal())]);
      const [ofA, ofB] = [(await confirmed(a)).length, (await confirmed(b)).length];
      expect(ofA).toBeLessThanOrEqual(1);
      expect(ofB).toBeLessThanOrEqual(1);
      expect(ofA + ofB).toBeGreaterThanOrEqual(1);
      expect((await derivedRows(first)).rows).toHaveLength(1);
      expect((await derivedRows(second)).rows[0]?.operation_id).toBe(
        (await derivedRows(first)).rows[0]?.operation_id,
      );
    } finally {
      await e.close();
    }
  }, 30_000);
});
