import { resolveVariables } from "@shoutory/core/content/variables";
import { createContext, useContext } from "react";

const Values = createContext<Readonly<Record<string, string>>>({});

/** The values of the workspace's variables, for every counter and preview of the composer. */
export const VariablesProvider = Values.Provider;

/** The values of the workspace's variables, by name. */
export const useValues = () => useContext(Values);

/** The text as it will be sent: each variable with a value written in, the others left as typed. */
export function useShown(): (text: string) => string {
  const values = useValues();
  return (text) => resolveVariables(text, values);
}
