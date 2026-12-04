import type { AuthService } from "../auth/auth.js";
import { enqueueMail, type MailDb } from "../mail/enqueue.js";
import type { MailLocale } from "../mail/templates.js";

// The mail follows the contact's language: Arabic when it starts with `ar`, English otherwise.
export const contactMailLocale = (locale: string): MailLocale =>
  locale.toLowerCase().startsWith("ar") ? "ar" : "en";

// The token rides in the URL fragment, which no server, proxy or Referer ever sees.
const linkOf = (origin: string, token: string): string => `${origin}/review#token=${token}`;

interface Contact {
  readonly workspaceId: string;
  readonly email: string;
  readonly locale: string;
}

/** Queues the review link mail, in the transaction that made the grant, so a rollback sends nothing. */
export async function queueReviewMail(
  db: MailDb,
  auth: Pick<AuthService, "mail" | "publicOrigin">,
  contact: Contact,
  token: string,
): Promise<void> {
  await enqueueMail(
    db,
    {
      workspaceId: contact.workspaceId,
      recipient: contact.email,
      template: "portal_review",
      locale: contactMailLocale(contact.locale),
      vars: {},
      link: linkOf(auth.publicOrigin, token),
    },
    auth.mail,
  );
}
