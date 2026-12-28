import { type MailLocale, mailLocale, requestLocale } from "./templates.js";

interface Db {
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

/** The language of a mail to a known address: the one its person chose, else the one of the request. */
export async function mailLanguage(
  db: Db,
  recipient: string,
  headers: Headers | undefined,
): Promise<MailLocale> {
  const { rows } = await db.query("SELECT app.chosen_locale_by_email($1) AS locale", [recipient]);
  const chosen = rows[0]?.locale;
  return typeof chosen === "string" ? mailLocale(chosen) : requestLocale(headers);
}
