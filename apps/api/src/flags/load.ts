import type { FlagState } from "@shoutory/core/flags";
import type { TenantTx } from "@shoutory/db/context";

interface LoadedFlag {
  readonly key: string;
  readonly description: string;
  readonly owner: string;
  readonly removeBy: string;
  readonly defaultOn: boolean;
  readonly instanceOverride: boolean | null;
}

export interface LoadedFlags {
  readonly flags: readonly LoadedFlag[];
  readonly snapshot: ReadonlyMap<string, FlagState>;
}

interface Row {
  readonly flag_key: string;
  readonly description: string;
  readonly owner: string;
  readonly remove_by: string;
  readonly default_on: boolean;
  readonly scope: "instance" | "organization" | "workspace" | null;
  readonly scope_id: string | null;
  readonly override_on: boolean | null;
}

// One row for each flag and each override the transaction's organization and workspaces reach.
const READ = `
  SELECT flag_key, description, owner, to_char(remove_by, 'YYYY-MM-DD') AS remove_by, default_on, scope, scope_id,
    override_on
  FROM app.flags_read()`;

interface Gathered {
  readonly row: Row;
  instance: boolean | null;
  readonly organizations: Map<string, boolean>;
  readonly workspaces: Map<string, boolean>;
}

function gather(rows: readonly Row[]): Map<string, Gathered> {
  const found = new Map<string, Gathered>();
  for (const row of rows) {
    const flag = found.get(row.flag_key) ?? {
      row,
      instance: null,
      organizations: new Map<string, boolean>(),
      workspaces: new Map<string, boolean>(),
    };
    found.set(row.flag_key, flag);
    if (row.override_on === null) continue;
    if (row.scope === "instance") flag.instance = row.override_on;
    else if (row.scope === "organization") flag.organizations.set(String(row.scope_id), row.override_on);
    else flag.workspaces.set(String(row.scope_id), row.override_on);
  }
  return found;
}

export async function loadFlags(tx: TenantTx): Promise<LoadedFlags> {
  const gathered = [...gather((await tx.query<Row>(READ)).rows)];
  const flags = gathered.map(([key, { row, instance }]) => ({
    key,
    description: row.description,
    owner: row.owner,
    removeBy: row.remove_by,
    defaultOn: row.default_on,
    instanceOverride: instance,
  }));
  const snapshot = new Map<string, FlagState>(
    gathered.map(([key, { row, instance, organizations, workspaces }]) => [
      key,
      {
        defaultOn: row.default_on,
        ...(instance === null ? {} : { instance }),
        organizations,
        workspaces,
      },
    ]),
  );
  return { flags, snapshot };
}
