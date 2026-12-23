import { Trans } from "@lingui/react/macro";
import { useState } from "react";
import { DirText } from "../../ui/dir-text";
import { hasThumb, kindOf, type Media } from "../media/media";
import type { Doc } from "./composer-data";
import { type Facts, useStateWord } from "./media-state";

type Medium = Doc["baseMedia"][number];

const FRAME = "w-full rounded-sm bg-surface-2";

function Film({ src, label }: { src: string; label: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <p className="text-sm">
        <Trans id="composer.preview.video_failed">This video cannot be played here.</Trans>
      </p>
    );
  }
  return (
    // biome-ignore lint/a11y/useMediaCaption: the writer's own upload; no captions file exists to offer
    <video
      src={src}
      aria-label={label}
      controls
      playsInline
      preload="metadata"
      onError={() => setFailed(true)}
      className={`aspect-video ${FRAME}`}
    />
  );
}

function File({ ws, medium, row }: { ws: string; medium: Medium; row: Media | undefined }) {
  const stateWord = useStateWord();
  const path = `/api/v1/workspaces/${ws}/media/${medium.media_id}`;
  if (row && row.state === "ready" && kindOf(row.mime) === "video") {
    return <Film src={`${path}/original`} label={medium.alt_text ?? row.file_name} />;
  }
  if (row && hasThumb(row)) {
    return (
      <img
        src={`${path}/derivatives/thumb`}
        alt={medium.alt_text ?? ""}
        loading="lazy"
        decoding="async"
        className={`aspect-square object-cover ${FRAME}`}
      />
    );
  }
  // The room is kept while the file is read or prepared, so nothing moves when it shows.
  return (
    <div className={`flex aspect-square flex-col items-center justify-center gap-1 p-2 text-sm ${FRAME}`}>
      {row ? (
        <>
          <DirText>{row.file_name}</DirText>
          <span>{stateWord(row.state)}</span>
        </>
      ) : null}
    </div>
  );
}

export function PreviewMedia({ ws, media, facts }: { ws: string; media: readonly Medium[]; facts: Facts }) {
  if (media.length === 0) return null;
  return (
    <ul className="grid grid-cols-[repeat(auto-fit,minmax(9rem,1fr))] gap-2">
      {media.map((medium) => (
        <li key={medium.media_id}>
          <File ws={ws} medium={medium} row={facts.get(medium.media_id)} />
        </li>
      ))}
    </ul>
  );
}
