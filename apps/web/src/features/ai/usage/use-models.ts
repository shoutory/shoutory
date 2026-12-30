import { useEffect, useState } from "react";
import { ApiError, request } from "../../../http/client";
import { useOnline } from "../../../shell/offline-banner";
import { aiPath, choiceOf, modelsSchema, type Served } from "./usage-data";

export type Models =
  | { readonly status: "loading" }
  | { readonly status: "done"; readonly models: readonly string[] }
  /** A `verdict` says what asking the provider met with; an `error` is our own server's refusal or silence. */
  | { readonly status: "failed"; readonly verdict?: string; readonly error?: ApiError };

async function askFor(path: string, provider: string, serverId: string | null): Promise<Models> {
  try {
    const body = { provider, ...(serverId === null ? {} : { server_id: serverId }) };
    const answer = await request(modelsSchema, `${path}/models`, { method: "POST", body });
    if (answer.verdict === "ok") return { status: "done", models: answer.models };
    return { status: "failed", verdict: answer.verdict };
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    return { status: "failed", error };
  }
}

/**
 * The models of the provider picked in the list. Each list is kept while the screen is open: the server allows only a
 * few in a minute. A list that failed is asked for again once the keys have changed.
 */
export function useModels(workspace: string, picked: Served | undefined, keyChanges: number) {
  const [known, setKnown] = useState<Readonly<Record<string, Models>>>({});
  const [seen, setSeen] = useState(keyChanges);
  if (seen !== keyChanges) {
    setSeen(keyChanges);
    setKnown((now) => Object.fromEntries(Object.entries(now).filter(([, list]) => list.status !== "failed")));
  }
  const key = picked ? choiceOf(picked) : "";
  const provider = picked?.provider;
  const serverId = picked?.server_id ?? null;
  // Offline nothing is asked, so no provider is blamed for a list that could not arrive.
  const online = useOnline();
  const missing = online && picked !== undefined && known[key] === undefined;
  useEffect(() => {
    if (!missing || provider === undefined) return;
    const keep = (models: Models) => setKnown((now) => ({ ...now, [key]: models }));
    keep({ status: "loading" });
    void askFor(aiPath(workspace), provider, serverId).then(keep);
  }, [workspace, key, provider, serverId, missing]);
  return {
    models: picked ? (known[key] ?? (online ? { status: "loading" as const } : undefined)) : undefined,
    retry: () => setKnown(({ [key]: _failed, ...rest }) => rest),
  };
}
