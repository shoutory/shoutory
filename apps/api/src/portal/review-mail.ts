import type { OriginPolicy } from "@shoutory/core/http/origin-policy";
import type { AuthService } from "../auth/auth.js";
import { enqueueMail, type MailDb } from "../mail/enqueue.js";
import type { MailLocale } from "../mail/templates.js";
import { linkBaseOf } from "../security/origin-policy.js";

// The mail follows the contact's language: Arabic when it starts with `ar`, English otherwise.
export const contactMailLocale = (locale: string): MailLocale =>
  locale.toLowerCase().startsWith("ar") ? "ar" : "en";

interface Contact {
  readonly workspaceId: string;
  readonly organizationId: string;
  readonly email: string;
  readonly locale: string;
}

/** Queues the review link mail, in the transaction that made the grant, so a rollback sends nothing. */
export async function queueReviewMail(
  db: MailDb,
  auth: Pick<AuthService, "mail">,
  policy: OriginPolicy,
  contact: Contact,
  token: string,
): Promise<void> {
  const base = linkBaseOf(policy, "portal", contact.organizationId);
  await enqueueMail(
    db,
    {
      workspaceId: contact.workspaceId,
      recipient: contact.email,
      template: "portal_review",
      locale: contactMailLocale(contact.locale),
      vars: {},
      // The token rides in the URL fragment, which no server, proxy or Referer ever sees.
      link: `${base}/review#token=${token}`,
    },
    auth.mail,
  );
}
