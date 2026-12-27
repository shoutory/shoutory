import { ApiError } from "../../../http/client";

type When = { local: string; zone: string };

type DropOutcome =
  | { kind: "moved" }
  | { kind: "pick"; reason: string; local: string; zone: string; next: string | null }
  | { kind: "refused"; error: ApiError };

// A time that does not exist or happens twice, or a move that has to be confirmed, is not a refusal to show: the form
// opens on the dropped time.
const PICK = new Set(["local_time_nonexistent", "local_time_ambiguous", "approval_reset_needs_confirm"]);

/** What becomes of a drop once the server has answered it. Any failure that is not the server's own answer is raised. */
export async function settleDrop(send: (when: When) => Promise<unknown>, when: When): Promise<DropOutcome> {
  try {
    await send(when);
    return { kind: "moved" };
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    const reason = error.details?.reason ?? "";
    if (!PICK.has(reason)) return { kind: "refused", error };
    return { kind: "pick", reason, ...when, next: error.details?.next_valid_local ?? null };
  }
}
