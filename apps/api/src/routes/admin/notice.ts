import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import type { AuthService } from "../../auth/auth.js";
import { callDefiner } from "../../errors/definer-refusal.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { asAdminWrite } from "./admin.js";

const MAX_CHARACTERS = 500;

// A line break becomes a space, so that words stay apart; control characters and direction marks go, since they can
// reorder or hide what is read.
const cleaned = (text: string): string =>
  text
    .replace(/[\t\n\v\f\r\u2028\u2029]+/g, " ")
    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, "")
    .trim();

// An empty text takes the notice down. Any other needs words that are left after cleaning.
const noticeText = z
  .string()
  .max(2000)
  .transform((raw, ctx) => {
    if (raw === "") return raw;
    const text = cleaned(raw);
    const length = Array.from(text).length;
    if (length > 0 && length <= MAX_CHARACTERS) return text;
    ctx.addIssue({ code: "custom", message: "a notice is 1 to 500 characters" });
    return z.NEVER;
  });

const noticeBody = z
  .strictObject({ text: noticeText, ends_at: z.iso.datetime({ offset: true }).optional() })
  .refine((body) => body.text === "" || body.ends_at !== undefined, "a notice has an end");

const noticeRow = z.object({ text: z.string(), ends_at: z.date() });

/** The notice that has not ended, or null. It says nothing of who wrote it. */
export async function readNotice(tx: TenantTx): Promise<{ text: string; ends_at: string } | null> {
  const { rows } = await tx.query("SELECT text, ends_at FROM app.instance_notice_read()");
  if (rows[0] === undefined) return null;
  const { text, ends_at } = noticeRow.parse(rows[0]);
  return { text, ends_at: ends_at.toISOString() };
}

export function registerNotice(app: App, auth: AuthService): void {
  defineRoute(app, {
    method: "put",
    path: "/api/v1/admin/notice",
    policy: "session",
    access: "user",
    body: noticeBody,
    handler: ({ c, body, clientAddress, inUserTx }) =>
      asAdminWrite(auth, c, inUserTx, async (tx) => {
        await callDefiner(tx, "SELECT app.instance_notice_set($1, $2, $3, $4)", [
          body.text,
          body.ends_at ?? null,
          c.get("requestId"),
          auth.ipHmac(clientAddress),
        ]);
        return { notice: await readNotice(tx) };
      }),
  });
}
