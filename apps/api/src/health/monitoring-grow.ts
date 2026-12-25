import type { StorageDriver } from "@shoutory/core/storage";
import { z } from "zod";
import { type Grow, type GrowFigures, growOf } from "./grow.js";
import { type FigureDeps, figure } from "./monitoring-figure.js";
import { type CauseReport, copyState, rows } from "./status.js";

export interface GrowDeps extends FigureDeps {
  readonly storage?: StorageDriver | undefined;
  readonly compose: boolean;
}

const recent = z
  .array(z.object({ minute: z.string(), cpu: z.number().nullable(), bands: z.array(z.number()) }))
  .nullable();

interface Row {
  readonly role: string;
  readonly seen_at: Date;
  readonly stopped_at: Date | null;
  readonly dismissed_at: Date | null;
  readonly recent_minutes: unknown;
}

async function runningCopies({ pool, now }: GrowDeps): Promise<NonNullable<GrowFigures["copies"]>> {
  const found = await rows<Row>(
    pool,
    "SELECT role, seen_at, stopped_at, dismissed_at, recent_minutes FROM app.copy_status()",
  );
  return found
    .filter((copy) => copyState(copy, now) === "running")
    .map((copy) => ({ role: copy.role, quarter: recent.parse(copy.recent_minutes) ?? [] }));
}

/** What the page read already, and what only the steps need. */
export async function growBlock(
  deps: GrowDeps,
  report: { readonly list: CauseReport["causes"] | null; readonly unavailable: readonly string[] },
  database:
    | { connections_max: number; connections_own: number | null; connections_other: number | null }
    | undefined,
): Promise<Grow> {
  const copies = await figure(deps, "copies for growing", () => runningCopies(deps));
  return growOf({
    copies: copies ?? null,
    database: database
      ? { max: database.connections_max, own: database.connections_own, other: database.connections_other }
      : null,
    causes: report.list?.map(({ cause }) => cause) ?? null,
    unavailable: report.unavailable,
    compose: deps.compose,
    storage: { driver: deps.storage?.name ?? "fs" },
  });
}
