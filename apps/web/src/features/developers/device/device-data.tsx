import { Trans } from "@lingui/react/macro";
import { z } from "zod";
import type { Words } from "../../../auth/auth-copy";
import type { ApiError } from "../../../http/client";
import { changeCopy } from "../../../settings/member-actions";
import { DirText } from "../../../ui/dir-text";

// What the command line login page sends, receives and says when something does not go through.
export const LOOKUP_PATH = "/api/auth/device/lookup";
export const APPROVE_PATH = "/api/auth/device/approve";
export const DENY_PATH = "/api/auth/device/deny";

const policy = { mode: z.enum(["bounded", "supervised"]), daily_post_cap: z.number() };

export const requestSchema = z.object({
  app_name: z.string(),
  requested_at: z.string(),
  address: z.string().nullable(),
  scopes: z.array(z.string()),
  // The workspaces this login reaches already, because the app was approved there before.
  reached: z.array(z.object({ workspace_id: z.string(), name: z.string(), ...policy })),
});
export type LoginRequest = z.infer<typeof requestSchema>;
export type Policy = Pick<LoginRequest["reached"][number], "mode" | "daily_post_cap">;

export const approvedSchema = z.object({ approved: z.literal(true) });
export const deniedSchema = z.object({ denied: z.literal(true) });

/** What a workspace gets when the app has no policy in it yet. */
export const DEFAULT_POLICY: Policy = { mode: "bounded", daily_post_cap: 3 };

export const DELETE_SCOPE = "posts:delete";

/** A typed code as the terminal shows it: two groups of four. */
export const shownCode = (typed: string): string => {
  const letters = typed.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
  return `${letters.slice(0, 4)}-${letters.slice(4)}`;
};

const GONE: Words = {
  what: <Trans id="device.gone.what">This code cannot be used</Trans>,
  meaning: (
    <Trans id="device.gone.meaning">
      It may be mistyped, expired or already used. Run the login command again to get a new code. If you
      already approved it, check your terminal or Connected apps.
    </Trans>
  ),
};
const TOO_MANY: Words = {
  what: <Trans id="device.too_many.what">Too many tries</Trans>,
  meaning: <Trans id="device.too_many.meaning">Wait half an hour, then run the login command again.</Trans>,
};
const NOT_CHECKED: Words = {
  what: <Trans id="device.not_checked.what">We could not check the code</Trans>,
  meaning: <Trans id="device.not_checked.meaning">Nothing was shared. Try again in a moment.</Trans>,
};
const UNKNOWN_OUTCOME: Words = {
  what: <Trans id="device.unknown.what">We do not know whether that was done</Trans>,
  meaning: (
    <Trans id="device.unknown.meaning">
      The answer did not arrive. Check your terminal or Connected apps before you try again.
    </Trans>
  ),
};

/** The consent page says the same for the same refusal. */
export const DELETE_BARRED_WHAT = (
  <Trans id="device.delete_barred.what">Only an Owner or an Admin can allow deleting posts</Trans>
);

// A person with one workspace has no box to untick.
function deleteBarred(names: string, alone: boolean): Words {
  return {
    what: DELETE_BARRED_WHAT,
    meaning: alone ? (
      <Trans id="device.delete_barred.meaning_one">
        You are neither in: <DirText>{names}</DirText>. Nothing was shared. Deny this request, or run the
        login command again without <DirText dir="ltr">--allow-delete</DirText>.
      </Trans>
    ) : (
      <Trans id="device.delete_barred.meaning">
        You are neither in: <DirText>{names}</DirText>. Nothing was shared. Untick those workspaces, deny this
        request, or run the login command again without <DirText dir="ltr">--allow-delete</DirText>.
      </Trans>
    ),
  };
}

// An approval or a denial whose answer is lost may have been recorded.
const outcomeUnknown = (error: ApiError) =>
  error.code === "network" || error.code === "invalid_response" || error.status >= 500;

export function deviceCopy(
  error: ApiError,
  deciding: boolean,
  nameOf: (workspaceId: unknown) => string,
  alone: boolean,
): Words {
  if (error.code === "not_found") return GONE;
  if (error.code === "too_many_requests") return TOO_MANY;
  const barred = error.lists?.workspaces;
  if (error.code === "forbidden" && barred) return deleteBarred(barred.map(nameOf).join(", "), alone);
  if (error.code === "step_up_required" || error.code === "forbidden") return changeCopy(error);
  return deciding ? (outcomeUnknown(error) ? UNKNOWN_OUTCOME : changeCopy(error)) : NOT_CHECKED;
}
