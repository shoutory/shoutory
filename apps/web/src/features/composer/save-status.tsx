import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useState } from "react";
import { readZone } from "../../account/prefs";
import type { ApiError } from "../../http/client";
import { Banner } from "../../ui/banner";
import { Button } from "../../ui/button";
import { isolate } from "../../ui/dir-text";
import { ErrorPanel } from "../../ui/error-panel";
import { LocalizedDateTime } from "../../ui/localized";
import { fitWords, kindOf } from "../media/media";
import { savedRefusalWords } from "../posts/post-words";
import { type Doc, mediaIdsOf, type Provider, withoutFile } from "./composer-data";
import type { Buffered, SaveState } from "./composer-save";
import { useMediaFacts } from "./media-state";

export function SaveIndicator({
  state,
  savedAt,
  online,
}: {
  state: SaveState;
  savedAt: Date | null;
  online: boolean;
}) {
  const shown = online ? state : "offline";
  // Only trouble and the end of it are announced; an ordinary save is not said aloud each time.
  const [trouble, setTrouble] = useState<"offline" | "paused" | null>(null);
  const [recovered, setRecovered] = useState(false);
  useEffect(() => {
    if (shown === "offline" || shown === "paused") {
      setTrouble(shown);
      setRecovered(false);
    } else if (shown === "saved" && trouble !== null) {
      setTrouble(null);
      setRecovered(true);
    }
  }, [shown, trouble]);
  return (
    <>
      <p data-testid="save-indicator" data-state={shown}>
        {shown === "offline" ? <Trans id="composer.save.offline">Not saved to the server</Trans> : null}
        {shown === "saving" ? <Trans id="composer.save.saving">Saving</Trans> : null}
        {shown === "unsaved" ? <Trans id="composer.save.unsaved">Unsaved changes</Trans> : null}
        {shown === "paused" ? (
          <Trans id="composer.save.paused">
            Saving paused for a moment. Your changes are kept on this device.
          </Trans>
        ) : null}
        {shown === "saved" && savedAt ? (
          <Trans id="composer.save.saved">
            Saved (<LocalizedDateTime value={savedAt} timeZone={readZone()} />)
          </Trans>
        ) : null}
      </p>
      <p role="status" data-testid="save-announce" className="sr-only">
        {trouble === "offline" ? <Trans id="composer.save.offline">Not saved to the server</Trans> : null}
        {trouble === "paused" ? (
          <Trans id="composer.save.paused">
            Saving paused for a moment. Your changes are kept on this device.
          </Trans>
        ) : null}
        {trouble === null && recovered ? (
          <Trans id="composer.save.recovered">Saved again. Your changes are on the server.</Trans>
        ) : null}
      </p>
    </>
  );
}

export function RestoreOffer({
  offer,
  onRestore,
  onDiscard,
}: {
  offer: Buffered | null;
  onRestore: () => void;
  onDiscard: () => void;
}) {
  if (offer === null) return null;
  const at = new Date(offer.at);
  return (
    <div data-testid="restore-offer">
      <Banner tone="info">
        <div className="flex flex-wrap items-center gap-3">
          <span>
            <Trans id="composer.restore.body">
              We found unsaved changes from <LocalizedDateTime value={at} timeZone={readZone()} />. Restore
              them?
            </Trans>
          </span>
          <Button data-testid="restore-yes" onPress={onRestore}>
            <Trans id="composer.restore.yes">Restore</Trans>
          </Button>
          <Button data-testid="restore-no" onPress={onDiscard}>
            <Trans id="composer.restore.no">Discard</Trans>
          </Button>
        </div>
      </Banner>
    </div>
  );
}

interface Refused {
  readonly error: ApiError;
  readonly workspace: string;
  readonly doc: Doc;
  readonly channels: {
    nameOf: (channelId: string) => string;
    providerOf: (channelId: string) => Provider | undefined;
  };
  readonly onDoc: (doc: Doc) => void;
  readonly onRetry: () => void;
  /** A button here goes away once it has worked: focus is moved first. */
  readonly onActed: () => void;
}

// The refusals that trying the same words again can get past, or that a person answers elsewhere.
const RETRIED = new Set(["request_already_open", "variant_has_history"]);

// A refusal that names no file.
function otherRefusal({ error, onRetry, onActed }: Refused) {
  const reason = error.details?.reason;
  const own = savedRefusalWords(reason);
  const again = error.status >= 500 || RETRIED.has(reason ?? "");
  const what = <Trans id="composer.save.failed.what">We could not save your changes</Trans>;
  const meaning = again ? (
    <Trans id="composer.save.failed.meaning">Your changes are kept on this device. Try saving again.</Trans>
  ) : (
    <Trans id="composer.save.refused.general">
      This post cannot be saved as it is. Change or remove what you added last. Your changes are kept on this
      device.
    </Trans>
  );
  const retry = (
    <Button
      data-testid="save-retry"
      onPress={() => {
        onActed();
        onRetry();
      }}
    >
      <Trans id="composer.save.retry">Save again</Trans>
    </Button>
  );
  return { what: own?.what ?? what, meaning: own?.meaning ?? meaning, action: again ? retry : null };
}

function RuleWords({ rule }: { rule: string | undefined }) {
  const { i18n } = useLingui();
  if (rule === undefined) return null;
  return rule === "pixel_limit" ? (
    <Trans id="composer.save.refused.pixels">
      The picture's size or shape is outside this network's limits.
    </Trans>
  ) : (
    i18n._(fitWords(rule))
  );
}

// What a refused save says, and the one thing to press about it.
function useRefused(refused: Refused) {
  const { error, workspace, doc, channels, onDoc, onActed } = refused;
  const media = error.details?.reason === "media_unavailable" ? error.details.media_id : undefined;
  const { facts } = useMediaFacts(workspace, media ? [...new Set([media, ...mediaIdsOf(doc)])] : []);
  if (media === undefined) return otherRefusal(refused);
  const channelId = error.details?.channel_id ?? "";
  const rule = error.details?.rule;
  // A file a rule refuses leaves that channel only; a file that is gone leaves the whole post.
  const only = new Set(doc.variants.map((one) => one.channelId)).size === 1;
  const from = rule === undefined || only ? null : channelId;
  const channel = isolate(channels.nameOf(channelId));
  const name = facts.get(media)?.file_name;
  const file = isolate(name ?? "");
  const how = {
    kindOf: (id: string) => kindOf(facts.get(id)?.mime ?? "image/png"),
    providerOf: channels.providerOf,
  };
  return {
    what: <Trans id="composer.refused.media.what">A file cannot be used</Trans>,
    meaning: (
      <>
        {name === undefined ? (
          <Trans id="composer.save.refused.unnamed_file">
            This file cannot be sent to {channel}. Your latest changes are not saved until you remove it.
          </Trans>
        ) : (
          <Trans id="composer.save.refused.file">
            {file} cannot be sent to {channel}. Your latest changes are not saved until you remove it.
          </Trans>
        )}{" "}
        <RuleWords rule={rule} />
      </>
    ),
    action: (
      <Button
        data-testid="save-remove"
        onPress={() => {
          onActed();
          onDoc(withoutFile(doc, media, from, how));
        }}
      >
        {from === null ? (
          <Trans id="composer.save.remove_file">Remove the file</Trans>
        ) : (
          <Trans id="composer.save.remove_from">Remove from {channel}</Trans>
        )}
      </Button>
    ),
  };
}

export function SaveFailure(refused: Refused) {
  const { what, meaning, action } = useRefused(refused);
  return (
    <div className="flex flex-col items-start gap-3" data-testid="save-failure">
      <ErrorPanel error={refused.error} what={what} meaning={meaning} />
      {action}
    </div>
  );
}

/** The words for the checks' live region, below the refusal itself. */
export function UnsavedNote() {
  return (
    <p data-testid="checks-unsaved" className="font-medium">
      <Trans id="composer.save.unsaved_changes">Your latest changes are not saved.</Trans>
    </p>
  );
}
