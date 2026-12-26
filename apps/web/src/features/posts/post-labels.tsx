import { useLingui } from "@lingui/react/macro";
import type { Target } from "./post-facts";

type Attempt = NonNullable<Target["attempts"]>[number];

const word = (words: Readonly<Record<string, string>>, code: string, other: string): string =>
  Object.hasOwn(words, code) ? (words[code] as string) : other;

/** Why an attempt failed, in words; `closed` for the failure nothing retries, which must promise no retry. */
export function useFailureWords(): (errorClass: string, closed: boolean) => string {
  const { t } = useLingui();
  const failures = {
    retryable_before_send: t({
      id: "posts.attempt.error.retryable_before_send",
      message: "failed before sending, will retry",
    }),
    retryable_after_send: t({
      id: "posts.attempt.error.retryable_after_send",
      message: "failed after sending, will retry",
    }),
    rate_limited: t({ id: "posts.attempt.error.rate_limited", message: "rate limited" }),
    auth_revoked: t({ id: "posts.attempt.error.auth_revoked", message: "access was withdrawn" }),
    permanent: t({ id: "posts.attempt.error.permanent", message: "refused" }),
    unknown: t({ id: "posts.attempt.error.unknown", message: "unknown failure" }),
    stopped: t({ id: "posts.attempt.error.stopped", message: "interrupted on our side, will be sent again" }),
  };
  const endings = {
    retryable_before_send: t({
      id: "posts.attempt.error.retryable_before_send.closed",
      message: "failed before sending, will not retry",
    }),
    retryable_after_send: t({
      id: "posts.attempt.error.retryable_after_send.closed",
      message: "failed after sending, will not retry",
    }),
    stopped: t({ id: "posts.attempt.error.stopped.closed", message: "interrupted on our side" }),
  };
  const other = t({ id: "posts.attempt.other", message: "Other" });
  return (errorClass, closed) => word(closed ? { ...failures, ...endings } : failures, errorClass, other);
}

/** One attempt in words: what it did, what it may have sent, the status number as it came, and what went wrong. */
export function useAttemptWords(): (attempt: Attempt, closed: boolean) => string[] {
  const { t } = useLingui();
  const failureOf = useFailureWords();
  const steps = {
    prepare: t({ id: "posts.attempt.step.prepare", message: "Preparing" }),
    commit: t({ id: "posts.attempt.step.commit", message: "Sending" }),
    poll: t({ id: "posts.attempt.step.poll", message: "Checking progress" }),
    read_back: t({ id: "posts.attempt.step.read_back", message: "Reading it back" }),
  };
  const effects = {
    none: t({ id: "posts.attempt.effect.none", message: "nothing was sent" }),
    possible: t({ id: "posts.attempt.effect.possible", message: "may have been sent" }),
    confirmed: t({ id: "posts.attempt.effect.confirmed", message: "sent" }),
  };
  const other = t({ id: "posts.attempt.other", message: "Other" });
  return (attempt, closed) => [
    word(steps, attempt.step, other),
    word(effects, attempt.effect, other),
    ...(attempt.http_status === null ? [] : [String(attempt.http_status)]),
    ...(attempt.error_class === null ? [] : [failureOf(attempt.error_class, closed)]),
  ];
}
