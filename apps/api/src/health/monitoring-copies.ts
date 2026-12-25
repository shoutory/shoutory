import { z } from "zod";
import { type FigureDeps, figure, readNow } from "./monitoring-figure.js";
import { copyState, figuresOld, rows } from "./status.js";

const count = z.number().nullable();
const minuteFigures = z
  .object({
    cpu_used: count,
    cpu_allowed: count,
    mem_peak: count,
    mem_limit: count,
    mem_machine: count,
    storage_free: count,
    storage_total: count,
    ffmpeg: z.string().nullable(),
  })
  .nullable();
const hourTotals = z.object({ total: z.number(), failed: z.number(), refused: z.number() }).nullable();

interface Row {
  readonly copy_id: string;
  readonly role: string;
  readonly name: string | null;
  readonly version: string | null;
  readonly started_at: Date;
  readonly seen_at: Date;
  readonly stopped_at: Date | null;
  readonly dismissed_at: Date | null;
  readonly minute: Date | null;
  readonly figures: unknown;
  readonly hour: unknown;
  readonly kills_day: string | null;
}

function copyOf(row: Row, state: "running" | "vanished", now: Date) {
  const held = minuteFigures.parse(row.figures);
  return {
    id: row.copy_id,
    name: row.name,
    role: row.role,
    version: row.version,
    started_at: row.started_at.toISOString(),
    seen_at: row.seen_at.toISOString(),
    state,
    figures_at: row.minute?.toISOString() ?? null,
    figures_old: figuresOld(row, now),
    cpu: { used: held?.cpu_used ?? null, allowed: held?.cpu_allowed ?? null },
    memory: {
      peak: held?.mem_peak ?? null,
      limit: held?.mem_limit ?? null,
      machine: held?.mem_machine ?? null,
    },
    storage: { free: held?.storage_free ?? null, total: held?.storage_total ?? null },
    kills_day: row.kills_day === null ? null : Number(row.kills_day),
    requests_hour: hourTotals.parse(row.hour),
    ffmpeg: held?.ffmpeg ?? null,
  };
}

type Copy = ReturnType<typeof copyOf>;

// A total with a part missing would read as a smaller installation than there is, so it is not given.
const sum = (values: readonly (number | null)[]): number | null =>
  values.length > 0 && values.every((value) => value !== null)
    ? values.reduce<number>((total, value) => total + (value ?? 0), 0)
    : null;

// No processor ceiling: a copy's figures do not say whether the limit is its own or the machine's.
const totalsOf = (copies: readonly Copy[]) => ({
  cpu_used: sum(copies.map((copy) => copy.cpu.used)),
  memory_peak: sum(copies.map((copy) => copy.memory.peak)),
  memory_limit: sum(copies.map((copy) => copy.memory.limit)),
  requests_hour: {
    total: sum(copies.map((copy) => copy.requests_hour?.total ?? null)),
    failed: sum(copies.map((copy) => copy.requests_hour?.failed ?? null)),
    refused: sum(copies.map((copy) => copy.requests_hour?.refused ?? null)),
  },
});

// By name, so that a row does not move each time its copy reports.
async function listCopies({ pool, now }: FigureDeps): Promise<Copy[]> {
  const found = await rows<Row>(
    pool,
    `SELECT copy_id, role, name, version, started_at, seen_at, stopped_at, dismissed_at, minute, figures, hour,
       kills_day FROM app.copy_status() ORDER BY name, copy_id`,
  );
  return found.flatMap((row) => {
    const state = copyState(row, now);
    return state ? [copyOf(row, state, now)] : [];
  });
}

/** The copies that run or have vanished, what the running ones hold together, and the versions among them. */
export async function copiesBlock(deps: FigureDeps) {
  const list = await figure(deps, "copies", () => listCopies(deps));
  const running = list?.filter((copy) => copy.state === "running");
  return {
    ...readNow(deps.now, list),
    list: list ?? null,
    total: running ? totalsOf(running) : null,
    versions: running ? [...new Set(running.flatMap((copy) => copy.version ?? []))].sort() : null,
  };
}
