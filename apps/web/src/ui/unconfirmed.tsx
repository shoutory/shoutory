import { Trans } from "@lingui/react/macro";

/** For a change whose answer was lost: it may have been made, so nothing here says it was not. */
export const UNCONFIRMED = {
  what: <Trans id="shared.unconfirmed.what">We could not confirm whether this was done</Trans>,
  meaning: <Trans id="shared.unconfirmed.meaning">Reload and check before you try again.</Trans>,
};

export const COMMENT_UNCONFIRMED = {
  what: <Trans id="shared.comment_unconfirmed.what">Your comment may have been sent</Trans>,
  meaning: <Trans id="shared.comment_unconfirmed.meaning">Sending it again can post it twice.</Trans>,
};
