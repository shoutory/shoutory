import { Trans } from "@lingui/react/macro";
import type { ReactNode } from "react";
import type { ApiError } from "../../../http/client";
import { changeCopy } from "../../../settings/member-actions";

interface Words {
  what: ReactNode;
  meaning: ReactNode;
}

/** What a member without the permission reads on any webhook page. */
export const WEBHOOKS_REFUSED = (
  <Trans id="webhooks.need_permission">
    You need the permission to manage developer tools to see webhooks. Ask an owner or admin of this
    workspace.
  </Trans>
);

const ADDRESS_NOT_ALLOWED: Words = {
  what: <Trans id="webhooks.address.what">This address is not allowed</Trans>,
  meaning: (
    <Trans id="webhooks.address.meaning">
      Use a public https address on port 443, with no user name or password in it. Nothing was saved. Change
      the address and try again.
    </Trans>
  ),
};

const BY_REASON: Record<string, Words> = {
  address_not_allowed: ADDRESS_NOT_ALLOWED,
  idempotency_key_consumed: {
    what: <Trans id="webhooks.shown_already.what">The secret was already shown</Trans>,
    meaning: (
      <Trans id="webhooks.shown_already.meaning">
        The change was saved and its secret is shown only once. Rotate the secret to get a new one.
      </Trans>
    ),
  },
  endpoint_cap: {
    what: <Trans id="webhooks.cap.what">We could not add the endpoint</Trans>,
    meaning: (
      <Trans id="webhooks.cap.meaning">
        This workspace already has 20 endpoints, the most it can hold. Delete one first. No endpoint was
        added.
      </Trans>
    ),
  },
};

// A lost answer leaves it open whether the server did the work, so the words never say either way.
const UNKNOWN: Words = {
  what: <Trans id="webhooks.unknown.what">We could not confirm the change</Trans>,
  meaning: (
    <Trans id="webhooks.unknown.meaning">
      It may or may not have been saved. Close this and reload the list before you try again.
    </Trans>
  ),
};

/** Two secrets sign during an overlap, so another rotation drops the older one with no overlap of its own. */
export function OldestSecretStops() {
  return (
    <Trans id="webhooks.rotate.oldest_stops">
      The oldest secret stops working now. A receiver that still uses it will refuse events until you give it
      the new one.
    </Trans>
  );
}

// A change that makes no secret, so a repeat of it has none to speak of.
const SAVED_ALREADY: Words = {
  what: <Trans id="webhooks.saved_already.what">This change was already saved</Trans>,
  meaning: (
    <Trans id="webhooks.saved_already.meaning">
      Nothing more was changed. Close this and check the list.
    </Trans>
  ),
};

export function writeCopy(
  error: ApiError,
  { newSecret = true, overlap = false }: { newSecret?: boolean; overlap?: boolean } = {},
): Words {
  if (!newSecret && error.details?.reason === "idempotency_key_consumed") return SAVED_ALREADY;
  const named = BY_REASON[error.details?.reason ?? ""];
  if (named) return named;
  if (error.state === "maintenance") {
    if (!overlap) return UNKNOWN;
    return {
      ...UNKNOWN,
      meaning: (
        <>
          {UNKNOWN.meaning} <OldestSecretStops />
        </>
      ),
    };
  }
  if (error.code === "precondition_failed") {
    return {
      what: <Trans id="webhooks.stale.what">This endpoint changed elsewhere</Trans>,
      meaning: (
        <Trans id="webhooks.stale.meaning">
          Nothing was changed. Close this, check the list and try again.
        </Trans>
      ),
    };
  }
  return changeCopy(error);
}
