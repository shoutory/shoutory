import { Trans, useLingui } from "@lingui/react/macro";
import type { Card } from "@shoutory/core/content";
import { Button } from "../../ui/button";
import { TextArea } from "../../ui/text-area";
import { TextField } from "../../ui/text-field";
import { thumbOf, useMediaFacts } from "./media-state";

interface Props {
  workspace: string;
  card: Card;
  hasFiles: boolean;
  readOnly: boolean;
  /** A change that takes something away, so it can be undone. */
  onTake: (card: Card | undefined) => void;
  onCard: (card: Card) => void;
}

function Words({ card, readOnly, onCard }: Pick<Props, "card" | "readOnly" | "onCard">) {
  const { t } = useLingui();
  return (
    <div className="flex w-full flex-col gap-3">
      <TextField
        testId="card-title"
        label={t({ id: "composer.card.name", message: "Card title" })}
        value={card.title}
        maxLength={300}
        isReadOnly={readOnly}
        onChange={(title) => onCard({ ...card, title })}
      />
      <TextArea
        testId="card-description"
        label={t({ id: "composer.card.description", message: "Card description" })}
        value={card.description}
        maxLength={1000}
        rows={3}
        isReadOnly={readOnly}
        onChange={(description) => onCard({ ...card, description })}
      />
    </div>
  );
}

export function CardFields({ workspace, card, hasFiles, readOnly, onTake, onCard }: Props) {
  const { image, ...plain } = card;
  const { facts } = useMediaFacts(workspace, image ? [image.media_id] : []);
  const thumb = thumbOf(facts, workspace, image?.media_id);
  return (
    <>
      {hasFiles ? (
        <p>
          <Trans id="composer.card.files">A link card is not sent while the post has files.</Trans>
        </p>
      ) : (
        <Words card={card} readOnly={readOnly} onCard={onCard} />
      )}
      {image && !hasFiles ? (
        // The room is kept while the picture is prepared.
        <div className="aspect-video w-40 rounded-sm bg-surface-2">
          {thumb ? <img src={thumb} alt="" className="size-full rounded-sm object-cover" /> : null}
        </div>
      ) : null}
      {readOnly ? null : (
        <div className="flex flex-wrap gap-3">
          {image && !hasFiles ? (
            <Button data-testid="card-image-remove" onPress={() => onTake(plain)}>
              <Trans id="composer.card.image_remove">Remove the card's picture</Trans>
            </Button>
          ) : null}
          <Button data-testid="card-remove" onPress={() => onTake(undefined)}>
            <Trans id="composer.card.remove">Remove the card</Trans>
          </Button>
        </div>
      )}
    </>
  );
}
