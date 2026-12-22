import { msg } from "@lingui/core/macro";

const CLASSES = {
  delivered: msg({ id: "webhooks.test.delivered", message: "Delivered" }),
  redirect: msg({ id: "webhooks.test.redirect", message: "Redirect, not followed" }),
  client_error: msg({ id: "webhooks.test.client_error", message: "Refused by the receiver (4xx)" }),
  server_error: msg({ id: "webhooks.test.server_error", message: "The receiver had an error (5xx)" }),
  timeout: msg({ id: "webhooks.test.timeout", message: "No answer in time (timeout)" }),
  tls: msg({ id: "webhooks.test.tls", message: "The secure connection failed (TLS)" }),
  dns: msg({ id: "webhooks.test.dns", message: "The host name could not be resolved (DNS)" }),
  refused: msg({ id: "webhooks.test.refused", message: "Connection refused" }),
  blocked: msg({ id: "webhooks.test.blocked", message: "Blocked: this address is not allowed" }),
  too_large: msg({ id: "webhooks.test.too_large", message: "The answer was too large" }),
  unreachable: msg({ id: "webhooks.test.unreachable", message: "The receiver could not be reached" }),
  no_result: msg({
    id: "webhooks.class.no_result",
    message: "No answer was recorded. It may have been received.",
  }),
  key_unusable: msg({
    id: "webhooks.class.key_unusable",
    message: "Nothing was sent: the signing secret could not be opened",
  }),
} as const;

/** What one attempt did, in the words both the test event and the delivery log use. */
export const classWords = (name: string) => CLASSES[name as keyof typeof CLASSES] ?? CLASSES.unreachable;
