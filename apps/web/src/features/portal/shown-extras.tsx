import { Trans } from "@lingui/react/macro";
import type { ShownExtras } from "@shoutory/core/portal/shown-extras";
import { DirText } from "../../ui/dir-text";
import { LinkCard } from "../../ui/link-card";

/** What a reader must know before the text: the warning it goes out behind, and that its files are hidden first. */
export function ShownWarning({ warning, sensitive }: Pick<ShownExtras, "warning" | "sensitive">) {
  return (
    <>
      {warning === undefined ? null : (
        <p data-testid="shown-warning" className="font-medium wrap-anywhere">
          <Trans id="share.warning">Content warning:</Trans> <DirText>{warning}</DirText>
        </p>
      )}
      {sensitive ? (
        <p data-testid="shown-sensitive" className="text-sm text-text-muted">
          <Trans id="share.sensitive">The files are marked as sensitive.</Trans>
        </p>
      ) : null}
    </>
  );
}

export function ShownCard({
  card,
  imageSrc,
}: {
  card: ShownExtras["card"] | undefined;
  imageSrc: (media: string) => string;
}) {
  if (!card) return null;
  const image = card.image_media_id;
  return <LinkCard card={card} imageSrc={image === undefined ? undefined : imageSrc(image)} />;
}
