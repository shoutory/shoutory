import { Trans } from "@lingui/react/macro";
import type { ReactNode } from "react";
import { type ApiError, outcomeUnknown } from "../http/client";
import { UNCONFIRMED } from "../ui/unconfirmed";

export type Screen =
  "sign-in" | "challenge" | "step-up" | "step-up-code" | "sign-up" | "reset" | "link" | "admin-link";
export interface Words {
  what: ReactNode;
  meaning: ReactNode;
}

// Copy is chosen by the answer's `code`, never by its status. The wrong-credentials copy names no lock and no time.
const TOO_MANY: Words = {
  what: <Trans id="auth.copy.too_many.what">Too many attempts</Trans>,
  meaning: <Trans id="auth.copy.too_many.meaning">Try again in a few minutes.</Trans>,
};
const UNAVAILABLE = <Trans id="auth.copy.unavailable.what">Shoutory is not reachable right now</Trans>;
// These two use a link that may work once only, so the way to find out is to sign in.
const SPENDS_LINK = (
  <Trans id="auth.copy.unconfirmed_link.meaning">Try signing in before you use the link again.</Trans>
);
const WRONG_CODE: Words = {
  what: <Trans id="auth.copy.wrong_code.what">That code is not right</Trans>,
  meaning: (
    <Trans id="auth.copy.wrong_code.meaning">Check the code in your authenticator app and try again.</Trans>
  ),
};

const EXPIRED: Words = {
  what: <Trans id="auth.copy.expired.what">Your sign-in expired</Trans>,
  meaning: <Trans id="auth.copy.expired.meaning">Start again from the sign-in page.</Trans>,
};

const PASSWORD_REFUSED: Words = {
  what: <Trans id="auth.copy.password_refused.what">That password is not accepted</Trans>,
  meaning: <Trans id="auth.copy.password_refused.meaning">Choose a longer or less common password.</Trans>,
};

const ADDRESS_TAKEN: Words = {
  what: <Trans id="auth.copy.admin_taken.what">This address already has an account</Trans>,
  meaning: (
    <Trans id="auth.copy.admin_taken.meaning">
      Sign in with it, then open the link again. The link still works.
    </Trans>
  ),
};

const BY_CODE: Record<Screen, Record<string, Words>> = {
  "sign-up": { validation_failed: PASSWORD_REFUSED },
  reset: { validation_failed: PASSWORD_REFUSED },
  link: {},
  "admin-link": {
    validation_failed: PASSWORD_REFUSED,
    conflict: ADDRESS_TAKEN,
    sso_required: {
      what: <Trans id="auth.copy.admin_held.what">This address signs in with a company account</Trans>,
      meaning: (
        <Trans id="auth.copy.admin_held.meaning">
          Use an address on another domain. The link still works.
        </Trans>
      ),
    },
  },
  "sign-in": {
    invalid_credentials: {
      what: <Trans id="auth.copy.sign_in.what">We could not sign you in</Trans>,
      meaning: <Trans id="auth.copy.sign_in.meaning">Check your email and password, then try again.</Trans>,
    },
    email_not_verified: {
      what: <Trans id="auth.copy.unverified.what">Confirm your email first</Trans>,
      meaning: (
        <Trans id="auth.copy.unverified.meaning">Your address is not confirmed yet. Ask for a link.</Trans>
      ),
    },
    password_reset_required: {
      what: <Trans id="auth.copy.breached.what">Choose a new password</Trans>,
      meaning: (
        <Trans id="auth.copy.breached.meaning">
          This password appeared in a data breach, so you need a new password.
        </Trans>
      ),
    },
  },
  challenge: {
    invalid_credentials: WRONG_CODE,
    unauthenticated: EXPIRED,
    validation_failed: EXPIRED,
  },
  // A well-formed wrong code is 401 `invalid_credentials`, one that is not six digits is 400 `validation_failed`.
  "step-up-code": {
    invalid_credentials: WRONG_CODE,
    validation_failed: WRONG_CODE,
    too_many_requests: {
      what: TOO_MANY.what,
      meaning: (
        <Trans id="auth.copy.lock_code.meaning">
          Repeated wrong codes lock this for a while. Try again in a few minutes.
        </Trans>
      ),
    },
  },
  "step-up": {
    validation_failed: {
      what: <Trans id="auth.copy.wrong_password.what">That password is not right</Trans>,
      meaning: <Trans id="auth.copy.wrong_password.meaning">Check it and try again.</Trans>,
    },
    too_many_requests: {
      what: TOO_MANY.what,
      meaning: (
        <Trans id="auth.copy.lock.meaning">
          Repeated wrong passwords lock sign-in for a while. Try again in a few minutes.
        </Trans>
      ),
    },
  },
};

const GENERIC: Record<Screen, Words> = {
  "sign-up": {
    what: <Trans id="auth.copy.sign_up_failed.what">We could not create your account</Trans>,
    meaning: <Trans id="auth.copy.failed.meaning">Nothing was changed. Try again.</Trans>,
  },
  reset: {
    what: <Trans id="auth.copy.reset_failed.what">We could not set your new password</Trans>,
    meaning: <Trans id="auth.copy.failed.meaning">Nothing was changed. Try again.</Trans>,
  },
  link: {
    what: <Trans id="auth.copy.link_failed.what">We could not complete that</Trans>,
    meaning: <Trans id="auth.copy.failed.meaning">Nothing was changed. Try again.</Trans>,
  },
  "admin-link": {
    what: <Trans id="auth.copy.link_failed.what">We could not complete that</Trans>,
    meaning: <Trans id="auth.copy.failed.meaning">Nothing was changed. Try again.</Trans>,
  },
  "sign-in": {
    what: <Trans id="auth.copy.sign_in_failed.what">We could not sign you in</Trans>,
    meaning: <Trans id="auth.copy.failed.meaning">Nothing was changed. Try again.</Trans>,
  },
  challenge: {
    what: <Trans id="auth.copy.code_failed.what">We could not check the code</Trans>,
    meaning: <Trans id="auth.copy.failed.meaning">Nothing was changed. Try again.</Trans>,
  },
  "step-up": {
    what: <Trans id="auth.copy.password_failed.what">We could not confirm your password</Trans>,
    meaning: <Trans id="auth.copy.failed.meaning">Nothing was changed. Try again.</Trans>,
  },
  "step-up-code": {
    what: <Trans id="auth.copy.code_failed.what">We could not check the code</Trans>,
    meaning: <Trans id="auth.copy.failed.meaning">Nothing was changed. Try again.</Trans>,
  },
};

const KEY_REUSED: Words = {
  what: <Trans id="auth.copy.key_reused.what">We could not save this</Trans>,
  meaning: (
    <Trans id="auth.copy.key_reused.meaning">
      An earlier try was sent with other details. Nothing was changed. Check the form and try again.
    </Trans>
  ),
};

/** The same words at every way of signing in. */
export const SUSPENDED: Words = {
  what: <Trans id="auth.copy.suspended.what">This account is suspended</Trans>,
  meaning: (
    <Trans id="auth.copy.suspended.meaning">
      You cannot sign in. Ask the operator of this Shoutory server.
    </Trans>
  ),
};

// A refusal that any write screen can meet is named by its reason, whatever the screen.
const BY_REASON: Record<string, Words> = {
  account_suspended: SUSPENDED,
  email_taken: ADDRESS_TAKEN,
  idempotency_key_reused: KEY_REUSED,
  idempotency_key_in_flight: {
    what: <Trans id="auth.copy.key_in_flight.what">That request is still running</Trans>,
    meaning: (
      <Trans id="auth.copy.key_in_flight.meaning">
        Wait a moment, then try again. Nothing is done twice.
      </Trans>
    ),
  },
  organization_in_deletion: {
    what: <Trans id="auth.copy.org_deletion.what">This organization is being deleted</Trans>,
    meaning: (
      <Trans id="auth.copy.org_deletion.meaning">
        Nothing was changed. Restore the organization first, then try again.
      </Trans>
    ),
  },
  workspace_archived: {
    what: <Trans id="auth.copy.archived.what">This workspace is archived</Trans>,
    meaning: (
      <Trans id="auth.copy.archived.meaning">
        It is read-only, so nothing was changed. An owner or admin can restore it.
      </Trans>
    ),
  },
  deletion_requested: {
    what: <Trans id="auth.copy.deletion_requested.what">This workspace is being deleted</Trans>,
    meaning: (
      <Trans id="auth.copy.deletion_requested.meaning">
        Nothing was changed. A workspace waiting for deletion cannot be archived.
      </Trans>
    ),
  },
};

export type ShellWords = { what: ReactNode; meaning?: ReactNode };

/**
 * For a screen of the signed-in shell: the title stays, and the reason catalogue says the rest. A wrong password
 * or code keeps its sentence, since the entry of its bare code speaks of something else; so does a repeated
 * submission, whose entry asks a program for a key that a person never sees.
 */
export function shellCopy(screen: Screen, error: ApiError): ShellWords {
  const words = authCopy(screen, error);
  const reason = String(error.details?.reason ?? "");
  const wrongProof =
    screen !== "link" &&
    reason === "" &&
    (error.code === "invalid_credentials" || error.code === "validation_failed");
  return wrongProof || reason.startsWith("idempotency_key_") ? words : { what: words.what };
}

export function authCopy(screen: Screen, error: ApiError): Words {
  const named = BY_REASON[error.details?.reason ?? ""];
  if (named) return named;
  const own = BY_CODE[screen][error.code];
  if (own) return own;
  if (error.code === "too_many_requests") return TOO_MANY;
  // A lost connection leaves the outcome unknown; only a server that says it is down is called unreachable.
  const down = error.state === "maintenance" && error.code !== "network";
  if (!down && !outcomeUnknown(error)) return GENERIC[screen];
  return {
    what: down ? UNAVAILABLE : UNCONFIRMED.what,
    meaning: screen === "reset" || screen === "admin-link" ? SPENDS_LINK : UNCONFIRMED.meaning,
  };
}
