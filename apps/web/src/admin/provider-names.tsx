import { createContext, type ReactNode, useContext, useEffect, useState } from "react";
import { z } from "zod";
import { ApiError, request } from "../http/client";
import { DirText } from "../ui/dir-text";

const providersSchema = z.array(z.object({ id: z.string(), display_name: z.string() }));
const NONE: ReadonlyMap<string, string> = new Map();

const NamesContext = createContext<ReadonlyMap<string, string>>(NONE);

/** The network's own name as the server's manifests give it; its id while that is not read. */
export function useNameOf(): (id: string) => string {
  const names = useContext(NamesContext);
  return (id) => names.get(id) ?? id;
}

export function ProviderName({ id }: { id: string }) {
  return <DirText>{useNameOf()(id)}</DirText>;
}

export function ProviderNames({ children }: { children: ReactNode }) {
  const [names, setNames] = useState(NONE);
  useEffect(() => {
    let current = true;
    request(providersSchema, "/api/v1/admin/providers").then(
      (providers) => {
        if (current) setNames(new Map(providers.map((one) => [one.id, one.display_name])));
      },
      (error: unknown) => {
        // The figures still read by their ids, so a failed read of the names takes nothing from the page.
        if (!(error instanceof ApiError)) throw error;
      },
    );
    return () => {
      current = false;
    };
  }, []);
  return <NamesContext value={names}>{children}</NamesContext>;
}
