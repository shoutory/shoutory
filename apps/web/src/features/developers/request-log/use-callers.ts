import { useEffect, useState } from "react";
import { z } from "zod";
import { ApiError, requestPages } from "../../../http/client";
import { keySchema, keysPath } from "../api-keys/api-keys-data";
import { groupSchema, MEMBERS, MINE } from "../connected-apps/connected-apps-data";
import type { CallRow, LogState, Principal } from "./request-log-data";

/** A key or app the log can be filtered by. An app is one member's grant, so the member tells two apart. */
export interface Caller extends Principal {
  readonly member?: string | null;
}

const keysOf = async (workspace: string): Promise<Caller[]> => {
  const keys = await requestPages(z.array(keySchema), keysPath(workspace));
  return keys.map((key) => ({ kind: "api_key", id: key.id, name: key.name }));
};

// Each list of apps holds the grants of every workspace; one holds the caller's own, the other the members'.
const appsOf = async (workspace: string, path: string): Promise<Caller[]> => {
  const apps = await requestPages(z.array(groupSchema), path);
  return apps.flatMap((app) =>
    app.grants
      .filter((grant) => grant.workspace_id === workspace)
      .map((grant) => ({
        kind: "app" as const,
        id: grant.id,
        name: app.name ?? app.client_id,
        member: grant.user_name,
      })),
  );
};

interface Listed {
  callers: Caller[];
  partial: boolean;
}

// A list that does not load leaves the others usable. Anything but a refused or failed call is a fault and is thrown.
async function listCallers(workspace: string): Promise<Listed> {
  const lists = await Promise.allSettled([
    keysOf(workspace),
    appsOf(workspace, MINE),
    appsOf(workspace, MEMBERS),
  ]);
  const callers: Caller[] = [];
  let partial = false;
  for (const list of lists) {
    if (list.status === "fulfilled") callers.push(...list.value);
    else if (list.reason instanceof ApiError) partial = true;
    else throw list.reason;
  }
  return { callers, partial };
}

const inRows = (rows: readonly CallRow[]) => rows.map((row) => [row.principal.id, row.principal] as const);

/**
 * The workspace's keys and connected apps, then any other caller seen in the rows read so far, such as a removed one.
 */
export function useCallers(workspace: string, state: LogState) {
  const [listed, setListed] = useState<Listed>({ callers: [], partial: false });
  const [seen, setSeen] = useState<ReadonlyMap<string, Principal>>(new Map());
  useEffect(() => {
    let current = true;
    void listCallers(workspace).then((next) => {
      if (current) setListed(next);
    });
    return () => {
      current = false;
    };
  }, [workspace]);
  const rows = state.status === "ready" ? state.rows : null;
  useEffect(() => {
    if (rows !== null) setSeen((before) => new Map([...before, ...inRows(rows)]));
  }, [rows]);
  const known = new Set(listed.callers.map((caller) => caller.id));
  const callers: readonly Caller[] = [
    ...listed.callers,
    ...[...seen.values()].filter((principal) => !known.has(principal.id)),
  ];
  return { callers, partial: listed.partial };
}
