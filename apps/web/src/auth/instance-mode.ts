import { type ZodType, z } from "zod";
import { asPublic, useLoad } from "../account/use-load";
import { request } from "../http/client";

export const mode = z.object({ open: z.boolean(), admin: z.boolean(), mail: z.boolean() });

// Until the server answers, and when it cannot, the screens offer what they would on a working instance: the server
// decides again on every request.
const ASSUMED: z.infer<typeof mode> = { open: true, admin: true, mail: true };

const readMode = <T>(schema: ZodType<T>, path: string) => asPublic(request(schema, path));

/**
 * What this installation offers: open sign-up, whether it has an admin yet and whether it can send mail. `waiting` is
 * true until the server has answered or the read has failed; `known` is true only once it has answered.
 */
export function useInstanceMode(): z.infer<typeof mode> & { waiting: boolean; known: boolean } {
  const { state } = useLoad(mode, "/api/v1/instance/signup", 0, readMode);
  const known = state.status === "done";
  return { ...(known ? state.data : ASSUMED), waiting: state.status === "loading", known };
}
