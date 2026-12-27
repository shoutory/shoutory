import type { Cause } from "./causes";
import type { Database, Monitoring, Server, Span } from "./monitoring-answer";

const MOST_BYTES = 16_384;
// Room kept for the line that says how many servers did not fit.
const NOTE_BYTES = 64;

// The text is pasted to other people, so it is built field by field and a text the server sends goes in only when it
// has the shape of a version, a code or a date. No name, address or id beyond four characters is ever read here.
const shaped = (pattern: RegExp) => (value: string | null) => (value && pattern.exec(value)?.[0]) || "?";
const version = shaped(/^[0-9A-Za-z][0-9A-Za-z.+~-]{0,39}/);
const code = shaped(/^[a-z][a-z0-9_-]{0,63}$/);
const day = shaped(/^\d{4}-\d{2}-\d{2}$/);
const shortId = shaped(/[0-9A-Za-z]{1,4}$/);

// Two places are enough for a share of a processor or a time, and a longer tail reads as noise.
const num = (value: number | null | undefined) =>
  value === null || value === undefined ? "n/a" : String(Math.round(value * 100) / 100);
const pairs = (values: Record<string, number | null | undefined>) =>
  Object.entries(values)
    .map(([key, value]) => `${key}=${num(value)}`)
    .join(" ");
const listed = <T>(rows: readonly T[] | null, say: (row: T) => string): string => {
  if (rows === null) return "n/a";
  return rows.length === 0 ? "none" : rows.map(say).join("; ");
};

const causeOf = ({ cause, count, provider_id }: Cause) =>
  [code(cause), count === undefined ? "" : `(${count})`, provider_id ? `[${code(provider_id)}]` : ""].join(
    "",
  );

function spanOf(span: Span): string {
  if (span === null) return "n/a";
  const p95 = span.p95 ? `${span.p95.over ? ">" : "<="}${span.p95.ms}` : "n/a";
  return `${pairs({ total: span.total, failed: span.failed, refused: span.refused })} p95_ms=${p95}`;
}

function publishingLines({ publishing }: Monitoring): string[] {
  const outcomes = (rows: Monitoring["publishing"]["week"]) =>
    listed(rows, ({ provider_id, ...counts }) => `${code(provider_id)} ${pairs(counts)}`);
  const reasons = (rows: Monitoring["publishing"]["reasons"]) =>
    listed(rows, (row) => `${code(row.provider_id)} ${row.reason ? code(row.reason) : "none"}=${row.total}`);
  return [
    `publishing 24h: ${outcomes(publishing.day)}`,
    `publishing 7d: ${outcomes(publishing.week)}`,
    `failure reasons 7d: ${reasons(publishing.reasons)}`,
    `paused: ${reasons(publishing.paused)}`,
    `api version ends: ${listed(publishing.api_versions, (one) => `${code(one.provider_id)}=${one.expires_on ? day(one.expires_on) : "none"}`)}`,
  ];
}

function workerOf({ worker }: Monitoring["queue"]): string {
  if (worker === null) return "n/a";
  if (worker.running) return "running";
  return worker.seen_at === null ? "never" : "silent";
}

function queueLines({ queue, work }: Monitoring): string[] {
  const figures = pairs({
    job_lag_s: queue.job_lag_seconds,
    outbox_lag_s: queue.outbox_lag_seconds,
    jobs_waiting: queue.jobs_waiting,
    overdue_s: queue.overdue_oldest_seconds,
    stuck: queue.stuck,
    unclear: queue.reconcile_backlog,
    checks_overdue: queue.reconcile_overdue,
  });
  const waits = (one: Monitoring["work"]["mail"]) => (one === null ? "n/a" : pairs(one));
  return [
    `queue: worker=${workerOf(queue)} jobs_installed=${queue.jobs_installed ?? "n/a"} ${figures}`,
    `under way: ${listed(queue.open_states, (one) => `${code(one.state)}=${one.total}`)}`,
    `mail: ${work.mail_set_up ? waits(work.mail) : "not set up"} | webhooks: ${waits(work.webhooks)} | media: ${waits(work.media)}`,
    `channels to reconnect: ${listed(work.channels_to_reconnect, (one) => `${code(one.provider_id)}=${one.total}`)}`,
  ];
}

function databaseOf(database: Database, index: number): string {
  const figures = pairs({
    size_bytes: database.size_bytes,
    used: database.connections_used,
    max: database.connections_max,
    own: database.connections_own,
    other: database.connections_other,
    longest_transaction_s: database.longest_transaction_seconds,
  });
  const standbys = listed(database.standbys, (one) => (one.caught_up ? "caught_up" : num(one.delay_seconds)));
  const about = database.connections_about ? " (about)" : "";
  return `database ${index + 1}: version ${version(database.version)} ${figures}${about} standbys: ${standbys}`;
}

function serverOf(server: Server, now: number): string {
  const since = (at: string | null) => (at === null ? null : Math.round((now - Date.parse(at)) / 1000));
  const { cpu, memory, storage, requests_hour: requests } = server;
  const role = ["api", "worker", "all"].includes(server.role) ? server.role : "?";
  return [
    `- ${role} ${version(server.version)} ${shortId(server.id)}: ${server.state}`,
    pairs({
      heard_s: since(server.seen_at),
      figures_s: since(server.figures_at),
      kills_24h: server.kills_day,
    }),
    `up_since=${new Date(server.started_at).toISOString()}`,
    `cores=${num(cpu.used)}/${num(cpu.allowed)}`,
    `memory=${num(memory.peak)}/${num(memory.limit)}/${num(memory.machine)}`,
    `storage_free=${num(storage.free)}/${num(storage.total)}`,
    `requests_1h=${requests ? pairs(requests) : "n/a"}`,
    `video=${server.ffmpeg === null ? "none" : version(server.ffmpeg)}`,
  ].join(" ");
}

function headLines(answer: Monitoring): string[] {
  const { causes, copies, requests, databases } = answer;
  return [
    "Shoutory diagnostics",
    `read at: ${new Date(answer.now).toISOString()}`,
    `app versions: ${listed(copies.versions, version)}`,
    `causes: ${listed(causes.list, causeOf)}`,
    `not checked: ${listed(causes.unavailable, code)}`,
    `tight=${code(answer.grow.tight)}`,
    `requests last hour: ${spanOf(requests.last_hour)}`,
    `requests last 24h: ${spanOf(requests.last_day)}`,
    "request figures count stopped servers too",
    ...publishingLines(answer),
    ...queueLines(answer),
    ...(databases.list?.map(databaseOf) ?? ["databases: n/a"]),
    `servers: ${copies.list === null ? "n/a" : copies.list.length}`,
  ];
}

/** Plain text of versions, figures and codes for a person who helps: 16 KB at most, the servers cut first. */
export function diagnosticsOf(answer: Monitoring): string {
  const size = (text: string) => new TextEncoder().encode(text).length;
  const lines = headLines(answer);
  const servers = answer.copies.list ?? [];
  const now = Date.parse(answer.now);
  let used = size(lines.join("\n"));
  let taken = 0;
  for (const server of servers) {
    const line = serverOf(server, now);
    used += size(line) + 1;
    if (used > MOST_BYTES - NOTE_BYTES) break;
    lines.push(line);
    taken += 1;
  }
  if (taken < servers.length) lines.push(`(${servers.length - taken} more servers left out)`);
  return lines.join("\n");
}
