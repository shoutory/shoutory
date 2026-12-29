import { Trans, useLingui } from "@lingui/react/macro";
import { type ReactNode, useState } from "react";

interface Props {
  /** The still picture, and the playable copy asked for when there is none, as for a video. */
  thumb: string;
  video: string;
  alt: string;
  /** A small picture in a list: decoration beside the post's words, never a player. */
  list?: boolean;
  /** Shown once neither the picture nor the video loads. */
  gone?: ReactNode;
  /** Told when neither the picture nor the video loads. */
  onUnshown?: () => void;
  className: string;
  /** The video's own classes, where the picture's would cut it. */
  videoClassName?: string;
  width?: number;
  height?: number;
}

/** A medium as a picture, and as its video where there is no picture. */
export function MediaStill({ thumb, video, alt, list = false, gone = null, ...rest }: Props) {
  const { onUnshown, className, videoClassName = className, ...size } = rest;
  const { t } = useLingui();
  const [step, setStep] = useState<"picture" | "video" | "neither">("picture");
  if (step === "neither") return gone;
  if (step === "picture") {
    return (
      <img
        {...size}
        src={thumb}
        alt={list ? "" : alt}
        loading="lazy"
        decoding="async"
        onError={() => setStep("video")}
        className={className}
      />
    );
  }
  // The fragment makes a phone draw a first frame instead of an empty box.
  const source = {
    ...size,
    src: `${video}#t=0.1`,
    preload: "metadata",
    onError: () => {
      setStep("neither");
      onUnshown?.();
    },
    className: videoClassName,
  } as const;
  if (list) return <video {...source} muted playsInline aria-hidden="true" tabIndex={-1} />;
  return (
    // biome-ignore lint/a11y/useMediaCaption: a person's own upload has no caption file to offer
    <video
      {...source}
      controls
      playsInline
      aria-label={alt === "" ? t({ id: "media.still.video", message: "Video" }) : alt}
    />
  );
}

/** The words for a medium in a box the size of the one its picture had. */
export function UnshownBox({ alt }: { alt: string | null }) {
  return (
    <div className="flex aspect-[4/3] w-80 max-w-full items-center overflow-auto rounded-md border border-border p-2">
      <Unshown alt={alt} />
    </div>
  );
}

/** What stands for a medium that cannot be shown: its alt text, or that it cannot be. Nothing says it is gone. */
export function Unshown({ alt }: { alt: string | null }) {
  return (
    <span dir="auto" className="text-sm">
      {alt ? alt : <Trans id="media.still.unshown">This picture or video cannot be shown here.</Trans>}
    </span>
  );
}
