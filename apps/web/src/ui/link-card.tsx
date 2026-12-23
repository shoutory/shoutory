import { Trans } from "@lingui/react/macro";
import type { Card } from "@shoutory/core/content";
import { DirText } from "./dir-text";

const WEB_ADDRESS = /^https?:\/\//i;

/** A link's card as it was read: its words are plain text, and only a web address is a link. */
export function LinkCard({
  card,
  imageSrc,
}: {
  card: Pick<Card, "uri" | "title" | "description">;
  /** Null while the picture is being prepared: its room is kept. */
  imageSrc?: string | null | undefined;
}) {
  return (
    <div data-testid="link-card" className="flex flex-col gap-1 rounded-md border border-border p-3">
      {imageSrc === null ? (
        <div data-testid="link-card-waiting" className="aspect-[1.91/1] w-full rounded-sm bg-surface-2" />
      ) : null}
      {imageSrc === undefined || imageSrc === null ? null : (
        <img
          src={imageSrc}
          alt=""
          width={382}
          height={200}
          loading="lazy"
          decoding="async"
          className="aspect-[1.91/1] h-auto w-full rounded-sm bg-surface-2 object-cover"
        />
      )}
      <p dir="auto" className="text-start font-medium wrap-anywhere">
        {card.title}
      </p>
      <p dir="auto" className="text-start text-sm wrap-anywhere">
        {card.description}
      </p>
      {WEB_ADDRESS.test(card.uri) ? (
        <a
          href={card.uri}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex min-h-6 pointer-coarse:min-h-11 items-center self-start text-sm underline wrap-anywhere"
        >
          <DirText dir="ltr">{card.uri}</DirText>
          <span className="sr-only">
            {" "}
            <Trans id="portal.link.new_tab">(opens in a new tab)</Trans>
          </span>
        </a>
      ) : (
        <p className="text-sm wrap-anywhere">
          <DirText dir="ltr">{card.uri}</DirText>
        </p>
      )}
    </div>
  );
}
