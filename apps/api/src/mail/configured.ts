import { Refusal } from "../errors/refusal.js";

/**
 * Refuses what only mail can finish. It is asked before anything is read, so the answer is the same for every address
 * and says nothing about an account.
 */
export function requireMail(instance: { readonly mailConfigured: boolean }): void {
  if (!instance.mailConfigured) {
    throw new Refusal("conflict", "no mail server is set", { details: { reason: "mail_not_set_up" } });
  }
}
