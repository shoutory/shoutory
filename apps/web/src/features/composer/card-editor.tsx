import { Trans, useLingui } from "@lingui/react/macro";
import { type Card, cardSchema } from "@shoutory/core/content";
import { findUrls } from "@shoutory/core/counting";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { useActions } from "../../auth/auth-frame";
import { type ApiError, keyedPost } from "../../http/client";
import { Button } from "../../ui/button";
import { DirText } from "../../ui/dir-text";
import { ErrorPanel } from "../../ui/error-panel";
import { TextField } from "../../ui/text-field";
import { CardFields } from "./card-fields";

const answer = z.object({ card: cardSchema.nullable() });
const MOST_PICKS = 3;
const SKELETON_DELAY_MS = 300;

export interface CardEditorProps {
  workspace: string;
  /** The text the card's link is picked from. */
  text: string;
  card: Card | undefined;
  hasFiles: boolean;
  readOnly: boolean;
  onCard: (card: Card | undefined) => void;
}

// One read of a page: the answer is a card, or nothing for a page that has none.
function useRead(workspace: string, onCard: CardEditorProps["onCard"]) {
  const [post] = useState(keyedPost);
  const [none, setNone] = useState(false);
  const actions = useActions();
  const read = (url: string) => {
    setNone(false);
    return actions.run("card", async () => {
      const path = `/api/v1/workspaces/${workspace}/link-card`;
      const { card } = await post(answer, path, { url });
      if (card === null) setNone(true);
      else onCard(card);
    });
  };
  return { read, none, ...actions };
}

// What keeps a button that reads a page from being pressed while there is no connection.
function useNeedsConnection(online: boolean) {
  const { t } = useLingui();
  const reason = t({ id: "auth.offline", message: "You are offline. This needs the server." });
  return online ? {} : { reason, "aria-disabled": true };
}

/** The links the text already holds, each one press away from its card. */
function CardPicks({
  text,
  online,
  onPick,
}: {
  text: string;
  online: boolean;
  onPick: (url: string) => void;
}) {
  const offline = useNeedsConnection(online);
  const links = [...new Set(findUrls(text).map((found) => found.url))]
    .filter((url) => /^https?:\/\//i.test(url))
    .slice(0, MOST_PICKS);
  return links.map((url) => (
    <Button
      key={url}
      data-testid="card-pick"
      className="max-w-full wrap-anywhere"
      {...offline}
      onPress={() => onPick(url)}
    >
      <Trans id="composer.card.pick">
        Card for <DirText dir="ltr">{url}</DirText>
      </Trans>
    </Button>
  ));
}

function LinkForm({ text, reading }: { text: string; reading: ReturnType<typeof useRead> }) {
  const { t } = useLingui();
  const [link, setLink] = useState("");
  const { read, online, busy } = reading;
  const offline = useNeedsConnection(online);
  const pick = (url: string) => {
    setLink(url);
    void read(url);
  };
  return (
    <>
      <CardPicks text={text} online={online} onPick={pick} />
      <TextField
        testId="card-link"
        label={t({ id: "composer.card.link", message: "Link" })}
        value={link}
        maxLength={2000}
        onChange={setLink}
      />
      <Button
        data-testid="card-get"
        busy={busy !== null}
        aria-disabled={busy !== null || link.trim() === ""}
        {...offline}
        onPress={() => void read(link.trim())}
      >
        <Trans id="composer.card.get">Get card</Trans>
      </Button>
    </>
  );
}

/**
 * The wait for a page: quiet for a moment, then the shape of a card. It offers no retry, since the read ends by itself
 * and the button that asked for it stays.
 */
function CardReading() {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setShown(true), SKELETON_DELAY_MS);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div role="status" aria-busy="true" className="flex w-full flex-col gap-2">
      {shown ? (
        <>
          <span className="sr-only">
            <Trans id="composer.card.reading">Reading the page</Trans>
          </span>
          <div aria-hidden="true" className="flex flex-col gap-2">
            <div className="h-24 rounded-md bg-surface-2" />
            <div className="h-4 w-48 max-w-full rounded-md bg-surface-2" />
          </div>
        </>
      ) : null}
    </div>
  );
}

function failureWords(error: ApiError) {
  if (error.code === "too_many_requests") {
    return {
      what: <Trans id="composer.card.limit.what">Too many cards were asked for</Trans>,
      meaning: (
        <Trans id="composer.card.limit.meaning">Your post did not change. Wait, then try again.</Trans>
      ),
    };
  }
  if (error.state === "forbidden") {
    return {
      what: <Trans id="composer.card.forbidden.what">You cannot add a card here</Trans>,
      meaning: (
        <Trans id="composer.card.forbidden.meaning">
          Your post did not change. Ask an owner of this workspace.
        </Trans>
      ),
    };
  }
  return {
    what: <Trans id="composer.card.failed.what">We could not read the link</Trans>,
    meaning: (
      <Trans id="composer.card.failed.meaning">
        Your post did not change. Try again, or publish without a card.
      </Trans>
    ),
  };
}

function CardFailure({ error }: { error: ApiError }) {
  const { what, meaning } = failureWords(error);
  return <ErrorPanel error={error} what={what} meaning={meaning} />;
}

// Reading, removing and undoing unmount the button that was pressed. Focus then goes to Undo, or to the card's
// section; a writer who has moved on elsewhere is left where they are.
function useKeptFocus(card: Card | undefined) {
  const section = useRef<HTMLElement>(null);
  const undo = useRef<HTMLButtonElement | null>(null);
  const wanted = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the card has changed
  useEffect(() => {
    if (!wanted.current) return;
    wanted.current = false;
    const at = document.activeElement;
    if (at === null || at === document.body || section.current?.contains(at)) {
      (undo.current ?? section.current)?.focus();
    }
  }, [card]);
  const move = () => {
    wanted.current = true;
  };
  return { section, undo, move };
}

/** The card of one link: read when asked, then the writer's to change or remove. Writing never waits for it. */
export function CardEditor(props: CardEditorProps) {
  const { workspace, text, card, hasFiles, readOnly, onCard } = props;
  // The card as it was before the last removal, so one press brings it back.
  const [before, setBefore] = useState<Card | null>(null);
  const focus = useKeptFocus(card);
  const reading = useRead(workspace, (next) => {
    setBefore(null);
    focus.move();
    onCard(next);
  });
  if (!card && (hasFiles || readOnly)) return null;
  const take = (next: Card | undefined) => {
    setBefore(card ?? null);
    focus.move();
    onCard(next);
  };
  return (
    <section
      ref={focus.section}
      tabIndex={-1}
      data-testid="card-editor"
      aria-labelledby="composer-card"
      className="flex flex-col items-start gap-3 outline-offset-2 focus-visible:outline-2 focus-visible:outline-focus"
    >
      <h3 id="composer-card" className="font-medium">
        <Trans id="composer.card.title">Link card</Trans>
      </h3>
      {card ? (
        <CardFields
          workspace={workspace}
          card={card}
          hasFiles={hasFiles}
          readOnly={readOnly}
          onTake={take}
          onCard={onCard}
        />
      ) : (
        <LinkForm text={text} reading={reading} />
      )}
      {reading.busy === null ? null : <CardReading />}
      {/* The region is on the page before its words, so they are announced. */}
      <p role="status" data-testid="card-none" className={reading.none ? "" : "sr-only"}>
        {reading.none ? <Trans id="composer.card.none">This page gives no card.</Trans> : null}
      </p>
      {reading.failure ? <CardFailure error={reading.failure} /> : null}
      {before && !readOnly ? (
        <Button
          ref={focus.undo}
          data-testid="card-undo"
          onPress={() => {
            focus.move();
            onCard(before);
            setBefore(null);
          }}
        >
          <Trans id="composer.card.undo">Undo remove</Trans>
        </Button>
      ) : null}
    </section>
  );
}
