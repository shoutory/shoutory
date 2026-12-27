import { createContext } from "react";

/** A published post keeps all an edit does not send: it changes its words and what the network lets it change. */
export const EditLocked = createContext(false);
