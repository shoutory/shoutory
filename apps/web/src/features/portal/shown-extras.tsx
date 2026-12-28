import { Trans } from "@lingui/react/macro";
import type { ShownExtras } from "@shoutory/core/portal/shown-extras";
import { DirText } from "../../ui/dir-text";
import { isWebAddress, LinkCard, WebAddress } from "../../ui/link-card";
import { useSettingWords } from "../../ui/setting-words";
import { humaniseKey } from "../approval/approval-words";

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

// The published settings, named as the members' screens name them; a key with no words shows as itself, never nothing.
export function ShownSettings({ settings }: { settings: ShownExtras["settings"] }) {
  const words = useSettingWords();
  if (!settings || settings.length === 0) return null;
  return (
    <dl className="flex flex-col gap-2" data-testid="shown-settings">
      {settings.map(({ key, value }) => (
        <div key={key} className="flex flex-col">
          <dt className="text-sm text-text-muted">{words.name(key) ?? humaniseKey(key)}</dt>
          <dd className="wrap-anywhere">
            {isWebAddress(value) ? (
              <WebAddress value={value} />
            ) : (
              <p dir="auto" className="whitespace-pre-wrap">
                {value}
              </p>
            )}
          </dd>
        </div>
      ))}
    </dl>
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
