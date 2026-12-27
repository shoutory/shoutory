// The writes of a client, timed on the stack of the capacity suite: the four calls of `api.mjs`, the time from an event
// to the first attempt to deliver it, and where the limit of the validate route refuses.
import {
  createRequest,
  draftMade,
  judgeWrite,
  measureWrites,
  rangeNote,
  WRITE_RUNS,
  WRITES,
  writeRow,
} from "./api.mjs";
import { exchange } from "./stress-cases-c.mjs";

const RECEIVER = "https://hooks.test/in";
const DELIVERY_WAIT_SECONDS = 60;
// What the validate bucket holds.
const VALIDATIONS_A_MINUTE = 60;
const WRITE_SCOPES = ["posts:read", "channels:read", "drafts:create", "posts:schedule"];
// The API's own buckets and the tool calls' shares: nothing timed is meant to be a refusal for having gone too fast.
const RATE_BUCKETS = "DELETE FROM app.rate_buckets WHERE scope LIKE 'api%' OR scope LIKE 'mcp%'";
const LAG_SQL = `SELECT extract(epoch FROM attempted_at - event_created_at)::float8 * 1000 AS ms
  FROM app.webhook_deliveries
  WHERE endpoint_id = $1 AND attempt = 1 AND attempted_at IS NOT NULL AND event_created_at >= $2`;

export const lagRow = (judged) => ({
  name: `write ${judged.route} p95, median of ${judged.runs} runs`,
  value: judged.p95,
  unit: "ms",
  // No limit to hold it to; with no delivery at all there is no figure either, and that is a miss.
  info: judged.p95 !== null,
  pass: judged.p95 !== null,
  note: rangeNote(judged),
});

/** `headers` are the refusal's, or null when no call was refused. The bucket gives one call back each second. */
export function probeRow({ taken, headers }, tookMs) {
  const wait = headers?.["retry-after"];
  const most = VALIDATIONS_A_MINUTE + Math.ceil(tookMs / 1000);
  return {
    name: "write validate post, calls taken before the first refusal",
    value: taken,
    unit: "calls",
    pass: wait !== undefined && taken >= VALIDATIONS_A_MINUTE && taken <= most,
    finding: true,
    note: `retry-after ${wait ?? "none"}; the calls took ${tookMs} ms`,
  };
}

async function apiKey(world, cookie, { organization, workspace, scopes }) {
  const body = { name: `measure ${scopes.length} scopes`, scopes, workspace_ids: [workspace] };
  const path = `/api/v1/organizations/${organization}/api-keys`;
  return (await world.call("POST", path, body, cookie)).json.data.key;
}

/** A key may schedule three posts a day until an owner says more; past that a post waits for an approver. */
export async function liftDailyCap(call, cookie, workspace) {
  const path = `/api/v1/workspaces/${workspace}/agent-policies`;
  const { data } = (await call("GET", `${path}?limit=50`, undefined, cookie)).json;
  for (const { id, version, mode, allowed_kinds } of data) {
    const body = { expected_version: version, mode, daily_post_cap: 1000, allowed_kinds };
    await call("PUT", `${path}/${id}`, body, cookie);
  }
}

// Both people sign in anew, since making a key asks for a sign-in of the last ten minutes.
async function writeContext(world, writer) {
  const founder = (await world.signIn()).jar.join("; ");
  const channel = await writer.connect();
  const keyOf = (cookie, at) => apiKey(world, cookie, at);
  const write = { ...channel.target, organization: channel.organization, scopes: WRITE_SCOPES };
  const read = { organization: world.organization, workspace: world.workspace, scopes: ["posts:read"] };
  const writeKey = await keyOf(channel.cookie, write);
  await liftDailyCap(world.call, channel.cookie, channel.target.workspace);
  return {
    cookie: channel.cookie,
    write: { ...channel.target, key: writeKey },
    search: { key: await keyOf(founder, read) },
    send: (request) => exchange(world, request),
    reset: async () => {
      world.refill();
      await world.client.query(RATE_BUCKETS);
    },
  };
}

async function webhookEndpoint(world, ctx) {
  const path = `/api/v1/workspaces/${ctx.write.workspace}/webhook-endpoints`;
  const body = { url: RECEIVER, event_types: ["post.created"] };
  return (await world.call("POST", path, body, ctx.cookie)).json.data.id;
}

async function lagRun(world, ctx, endpoint, calls) {
  await ctx.reset();
  const since = (await world.client.query("SELECT clock_timestamp() AS at")).rows[0].at;
  let made = 0;
  for (let at = 0; at < calls; at += 1) if (draftMade(await ctx.send(createRequest(ctx))) !== null) made += 1;
  let lags = [];
  for (let second = 0; second <= DELIVERY_WAIT_SECONDS && (lags.length < made || second === 0); second += 1) {
    await world.sleep(1000);
    lags = (await world.client.query(LAG_SQL, [endpoint, since])).rows.map((row) => row.ms);
  }
  return { times: lags, errors: calls - lags.length };
}

async function deliveryLag(world, ctx, calls) {
  const endpoint = await webhookEndpoint(world, ctx);
  const runs = [];
  for (let run = 0; run < WRITE_RUNS; run += 1) runs.push(await lagRun(world, ctx, endpoint, calls));
  return judgeWrite("outbox to first delivery attempt", runs);
}

async function probe(ctx) {
  const [validate] = WRITES;
  await ctx.reset();
  const began = Date.now();
  const sent = Array.from({ length: VALIDATIONS_A_MINUTE }, () => ctx.send(validate.request(ctx)));
  const first = await Promise.all(sent);
  let refused = first.find((answer) => answer.status === 429);
  let taken = first.filter((answer) => answer.status === 200).length;
  // One at a time from here, until the refusal or twice the bucket.
  while (!refused && taken < 2 * VALIDATIONS_A_MINUTE) {
    const answer = await ctx.send(validate.request(ctx));
    if (answer.status === 429) refused = answer;
    else taken += 1;
  }
  return probeRow({ taken, headers: refused?.headers ?? null }, Date.now() - began);
}

/**
 * `writer.connect()` makes a person of their own with a connected channel and answers their cookie, organization and
 * `{ workspace, channel }`. The search reads the seeded workspace of the founder.
 */
export async function writesPhase(run, world, writer, log) {
  const ctx = await writeContext(world, writer);
  const calls = run.scale.writes;
  const judged = await measureWrites(ctx, WRITES, { calls, log });
  const refused = await probe(ctx);
  // Last, since an endpoint makes every later draft an event to deliver.
  const lag = await deliveryLag(world, ctx, calls);
  run.write("writes.json", { writes: judged, lag, probe: refused });
  run.rows.push(...judged.map(writeRow), lagRow(lag), refused);
}
