import { Trans, useLingui } from "@lingui/react/macro";
import type { VariantView } from "@shoutory/core/approval/view-model";
import { useRef } from "react";
import { DirText } from "../../../ui/dir-text";
import { LocalizedDateTime } from "../../../ui/localized";
import { SelectionComment } from "../../comments/comment-compose";
import { humaniseKey, useLanguageName, usePostTypeWord } from "../approval-words";

// One target exactly as it will go out: the text as the network is sent it, every setting with the defaults marked,
// every medium with its alt text, and the time with its zone. Post text reads in its own direction, block by block.
const isPlain = (value: unknown): value is string | number =>
  typeof value === "string" || typeof value === "number";

function SettingValue({ value }: { value: unknown }) {
  const { t } = useLingui();
  if (typeof value === "boolean") {
    return value
      ? t({ id: "approval.setting.yes", message: "Yes" })
      : t({ id: "approval.setting.no", message: "No" });
  }
  if (isPlain(value)) return <DirText>{String(value)}</DirText>;
  if (Array.isArray(value) && value.every(isPlain)) return <DirText>{value.join(", ")}</DirText>;
  return t({ id: "approval.setting.custom", message: "Customised" });
}

function Settings({ settings }: { settings: VariantView["settings"] }) {
  if (settings.length === 0) return null;
  return (
    <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1" data-testid="approval-settings">
      {settings.map((setting) => (
        <div
          key={setting.key}
          className="contents"
          data-testid="approval-setting"
          data-source={setting.source}
        >
          <dt className="text-text-muted">{humaniseKey(setting.key)}</dt>
          <dd>
            <SettingValue value={setting.value} />
            {setting.source === "default" ? (
              <span className="ms-2 text-sm text-text-muted">
                <Trans id="approval.setting.default">(default)</Trans>
              </span>
            ) : null}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** What a reviewer sees under a medium that has no alt text, on the member, client and shared screens alike. */
export function NoAltText() {
  return (
    <span className="text-sm">
      <Trans id="approval.media.no_alt">No alt text</Trans>
    </span>
  );
}

function Media({ ws, media }: { ws: string; media: VariantView["media"] }) {
  const { t } = useLingui();
  if (media.length === 0) return null;
  return (
    <ul className="flex flex-wrap gap-3" data-testid="approval-media">
      {media.map((medium) => (
        <li key={medium.media_id} className="flex w-40 flex-col gap-1" data-testid="approval-medium">
          <img
            src={`/api/v1/workspaces/${ws}/media/${medium.media_id}/derivatives/thumb`}
            alt={medium.alt_text ?? ""}
            loading="lazy"
            decoding="async"
            className="aspect-square w-full rounded-sm object-cover"
          />
          <span className="text-sm" data-testid="approval-alt">
            {medium.alt_text === null || medium.alt_text === "" ? (
              <NoAltText />
            ) : (
              <DirText>{medium.alt_text}</DirText>
            )}
          </span>
          {medium.crop === null ? null : (
            <span className="text-sm text-text-muted">
              {t({ id: "approval.media.cropped", message: "Cropped" })}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

export function VariantCard({
  ws,
  view,
  commentOn,
  onCommentSent,
}: {
  ws: string;
  view: VariantView;
  commentOn: { postId: string; versionId: string };
  onCommentSent: () => void;
}) {
  const { t } = useLingui();
  const words = useRef<HTMLParagraphElement>(null);
  const typeWord = usePostTypeWord();
  const languageName = useLanguageName();
  return (
    <article
      data-testid="approval-variant"
      className="flex flex-col gap-3 rounded-md border border-border p-4"
      aria-label={t({ id: "approval.variant.label", message: `Post to ${view.channel.display_name}` })}
    >
      <header className="flex flex-wrap items-baseline gap-x-3">
        <h3 className="font-heading text-lg">
          <DirText>{view.channel.display_name}</DirText>
        </h3>
        {view.channel.handle === null ? null : (
          <span className="text-text-muted">
            <DirText dir="ltr">{view.channel.handle}</DirText>
          </span>
        )}
        <span className="text-sm text-text-muted">{typeWord(view.post_type)}</span>
        {view.locale === null ? null : (
          <span className="text-sm text-text-muted">{languageName(view.locale)}</span>
        )}
      </header>
      <p ref={words} dir="auto" className="whitespace-pre-wrap" data-testid="approval-text">
        {view.text}
      </p>
      {view.text_is_draft ? (
        <SelectionComment
          where={{ workspace: ws, ...commentOn }}
          variant={{ channel_id: view.channel.id, locale: view.locale }}
          text={view.text}
          textRef={words}
          onSent={onCommentSent}
        />
      ) : null}
      {view.parts.map((part) => (
        <p
          key={`${part.kind}-${part.text}`}
          dir="auto"
          className="whitespace-pre-wrap border-s-2 border-border ps-3"
          data-testid="approval-part"
        >
          {part.text}
        </p>
      ))}
      <Media ws={ws} media={view.media} />
      <Settings settings={view.settings} />
      <p data-testid="approval-schedule">
        <Trans id="approval.variant.goes_out">Goes out</Trans>{" "}
        <LocalizedDateTime value={new Date(view.schedule.due_at)} timeZone={view.schedule.due_tz} />
      </p>
    </article>
  );
}
