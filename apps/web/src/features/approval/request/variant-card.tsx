import { Trans, useLingui } from "@lingui/react/macro";
import type { VariantView } from "@shoutory/core/approval/view-model";
import { useRef, useState } from "react";
import { Card } from "../../../ui/card";
import { CopyNote } from "../../../ui/copy-note";
import { DirText } from "../../../ui/dir-text";
import { LinkCard } from "../../../ui/link-card";
import { LocalizedDateTime } from "../../../ui/localized";
import { MediaStill, Unshown } from "../../../ui/media-still";
import { useSettingWords } from "../../../ui/setting-words";
import { SelectionComment } from "../../comments/comment-compose";
import { useMediaFacts, useStateWord } from "../../composer/media-state";
import { AiMark } from "../ai-mark";
import { humaniseKey, useLanguageName, usePostTypeWord } from "../approval-words";

// One target exactly as it will go out: the text as the network is sent it, every setting with the defaults marked,
// every medium with its alt text, and the time with its zone. Post text reads in its own direction, block by block.
const isPlain = (value: unknown): value is string | number =>
  typeof value === "string" || typeof value === "number";

function SettingValue({ name, value }: { name: string; value: unknown }) {
  const { t } = useLingui();
  const words = useSettingWords();
  if (typeof value === "string") return <DirText>{words.value(name, value) ?? value}</DirText>;
  if (typeof value === "boolean") {
    return value
      ? t({ id: "approval.setting.yes", message: "Yes" })
      : t({ id: "approval.setting.no", message: "No" });
  }
  if (isPlain(value)) return <DirText>{String(value)}</DirText>;
  if (Array.isArray(value) && value.every(isPlain)) return <DirText>{value.join(", ")}</DirText>;
  return t({ id: "approval.setting.custom", message: "Customised" });
}

// The warning covers the post on the network, so the approver reads it before the words it covers.
function Warning({ text }: { text: string }) {
  const words = useSettingWords();
  if (text === "") return null;
  return (
    <p className="font-medium" data-testid="approval-warning">
      {words.warning}: <DirText>{text}</DirText>
    </p>
  );
}

function Settings({ settings }: { settings: VariantView["settings"] }) {
  const words = useSettingWords();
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
          <dt className="text-text-muted">{words.name(setting.key) ?? humaniseKey(setting.key)}</dt>
          <dd>
            <SettingValue name={setting.key} value={setting.value} />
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

interface Medium {
  readonly media_id: string;
  readonly alt_text: string | null;
  readonly crop?: unknown;
  readonly profile?: string | undefined;
}

// The box of a medium that loads neither way says what is known of it: the file's state while it is not ready, else what
// it was. Only the server's answer says that it is gone.
function NotShown({ alt, state, gone }: { alt: string; state: string | undefined; gone: boolean }) {
  const stateWord = useStateWord();
  const words = () => {
    if (state !== undefined && state !== "ready") return stateWord(state);
    if (alt !== "") return <DirText>{alt}</DirText>;
    if (!gone) return <Unshown alt={null} />;
    return (
      <Trans id="evergreen.status.media_unavailable">
        A picture or video of a post is no longer available.
      </Trans>
    );
  };
  return (
    <div className="flex aspect-square w-full items-center overflow-hidden rounded-sm border border-border p-2 text-sm">
      {words()}
    </div>
  );
}

interface StillProps {
  ws: string;
  medium: Medium;
  state: string | undefined;
  gone: boolean;
  onUnshown: () => void;
}

// A file that could not be shown while it was being prepared is tried again once it is ready.
function Still({ ws, medium, state, gone, onUnshown }: StillProps) {
  const [waited, setWaited] = useState(false);
  if (!waited && state !== undefined && state !== "ready") setWaited(true);
  const derivatives = `/api/v1/workspaces/${ws}/media/${medium.media_id}/derivatives`;
  const alt = medium.alt_text ?? "";
  return (
    <MediaStill
      key={waited && state === "ready" ? "again" : "first"}
      thumb={`${derivatives}/thumb`}
      video={`${derivatives}/stripped`}
      alt={alt}
      gone={<NotShown alt={alt} state={state} gone={gone} />}
      onUnshown={onUnshown}
      className="aspect-square w-full rounded-sm object-cover"
      videoClassName="aspect-square w-full rounded-sm object-contain"
    />
  );
}

/** The files of one channel's post, each with its alt text. */
export function Media({ ws, media }: { ws: string; media: readonly Medium[] }) {
  const { t } = useLingui();
  const [unshown, setUnshown] = useState<ReadonlySet<string>>(new Set());
  // The server is asked about a file only for its copy for a network, or once it cannot be shown.
  const { facts, gone } = useMediaFacts(
    ws,
    media
      .filter((medium) => medium.profile !== undefined || unshown.has(medium.media_id))
      .map((medium) => medium.media_id),
  );
  const copyOf = ({ media_id, profile }: Medium) =>
    profile !== undefined && facts.get(media_id)?.derivatives[profile] === "ready"
      ? `/api/v1/workspaces/${ws}/media/${media_id}/derivatives/${profile}`
      : undefined;
  if (media.length === 0) return null;
  return (
    <ul className="flex flex-wrap gap-3" data-testid="approval-media">
      {media.map((medium) => (
        <li key={medium.media_id} className="flex w-40 flex-col gap-1" data-testid="approval-medium">
          <Still
            ws={ws}
            medium={medium}
            state={facts.get(medium.media_id)?.state}
            gone={gone.has(medium.media_id)}
            onUnshown={() => setUnshown((now) => new Set(now).add(medium.media_id))}
          />
          <span className="text-sm" data-testid="approval-alt">
            {medium.alt_text === null || medium.alt_text === "" ? (
              <NoAltText />
            ) : (
              <DirText>{medium.alt_text}</DirText>
            )}
          </span>
          {medium.profile === undefined ? null : <CopyNote href={copyOf(medium)} />}
          {medium.crop == null ? null : (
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
  warningKey,
}: {
  ws: string;
  view: VariantView;
  warningKey: string | null;
  commentOn: { postId: string; versionId: string };
  onCommentSent: () => void;
}) {
  const { t } = useLingui();
  const words = useRef<HTMLParagraphElement>(null);
  const typeWord = usePostTypeWord();
  const languageName = useLanguageName();
  const warning = view.settings.find((setting) => setting.key === warningKey);
  const warned = typeof warning?.value === "string" && warning.value !== "" ? warning.value : "";
  return (
    <Card
      as="article"
      data-testid="approval-variant"
      className="flex flex-col gap-3"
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
      {view.ai_assisted ? <AiMark level={view.ai_assisted} /> : null}
      <Warning text={warned} />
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
      {view.card ? (
        <LinkCard
          card={view.card}
          imageSrc={
            view.card.image && `/api/v1/workspaces/${ws}/media/${view.card.image.media_id}/derivatives/thumb`
          }
        />
      ) : null}
      <Settings settings={view.settings.filter((setting) => !warned || setting !== warning)} />
      {view.schedule ? (
        <p data-testid="approval-schedule">
          <Trans id="approval.variant.goes_out">Goes out</Trans>{" "}
          <LocalizedDateTime value={new Date(view.schedule.due_at)} timeZone={view.schedule.due_tz} />
        </p>
      ) : null}
    </Card>
  );
}
