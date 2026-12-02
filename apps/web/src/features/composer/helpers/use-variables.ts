import { useEffect, useState } from "react";
import { ApiError, requestPages } from "../../../http/client";
import { helperBase, snippetList, valuesOf } from "./helpers-data";

const NONE: Readonly<Record<string, string>> = {};

/**
 * The workspace's variables and their values, read once when the composer opens and again when the drawer changes one.
 * A list that cannot be read leaves every variable without a value: the text keeps its tokens and the checks name them.
 */
export function useVariables(workspace: string): {
  values: Readonly<Record<string, string>>;
  reread: () => void;
} {
  const [values, setValues] = useState(NONE);
  const [round, setRound] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `round` asks for a new read
  useEffect(() => {
    let current = true;
    requestPages(snippetList, `${helperBase(workspace)}/snippets?limit=100`).then(
      (rows) => current && setValues(valuesOf(rows)),
      (error: unknown) => {
        if (!(error instanceof ApiError)) throw error;
      },
    );
    return () => {
      current = false;
    };
  }, [workspace, round]);
  return { values, reread: () => setRound((now) => now + 1) };
}
