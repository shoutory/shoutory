// One whole look for notices: every kind the job asks for, each with the same limit.
const KINDS =
  "token_expiry,reconnect_deadline,channel_at_risk,post_published,approval_reminder,needs_human,unverified,held_media,drafts_day_30,feed_failing";

export const lookSql = (limit: number, columns = "n.*") =>
  `SELECT ${columns} FROM unnest('{${KINDS}}'::text[]) AS k (kind)
   CROSS JOIN LATERAL app.notice_candidates(k.kind, ${limit}) AS n`;
