import type { MailLocale } from "../../mail/templates.js";

const WORDS: Record<MailLocale, { dir: "ltr" | "rtl"; title: string; body: string }> = {
  en: {
    dir: "ltr",
    title: "Too many attempts",
    body: "Wait a minute, then start again from the app.",
  },
  ar: {
    dir: "rtl",
    title: "محاولات كثيرة",
    body: "انتظر دقيقة، ثم ابدأ من جديد من التطبيق.",
  },
};

// Fixed words only: nothing the asker sent is in it. No style, script or link, so the page policy of the server holds.
const pageOf = (locale: MailLocale): string => {
  const { dir, title, body } = WORDS[locale];
  return `<!doctype html>
<html lang="${locale}" dir="${dir}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
</head>
<body>
<h1>${title}</h1>
<p>${body}</p>
</body>
</html>
`;
};

/** What a person sees when they asked for authorization too often: a page, never data. */
export function waitPage(locale: MailLocale, waitSeconds: number, cookies: readonly string[]): Response {
  const headers = new Headers({
    "cache-control": "no-store",
    "content-type": "text/html; charset=utf-8",
    "retry-after": String(waitSeconds),
  });
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  return new Response(pageOf(locale), { status: 429, headers });
}
