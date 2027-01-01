import { Trans } from "@lingui/react/macro";

/** Says that the channel is sent a smaller copy of this picture, and opens that very file once it is made. */
export function CopyNote({ href }: { href: string | undefined }) {
  return (
    <p data-testid="copy-note" className="text-sm text-text-muted">
      <Trans id="share.media.copy">This channel gets a smaller copy of this picture.</Trans>{" "}
      {href === undefined ? null : (
        <a
          href={href}
          target="_blank"
          rel="noreferrer"
          className="inline-flex min-h-6 pointer-coarse:min-h-11 items-center link-alone"
        >
          <Trans id="share.media.copy_open">Open that copy</Trans>
          <span className="sr-only">
            {" "}
            <Trans id="portal.link.new_tab">(opens in a new tab)</Trans>
          </span>
        </a>
      )}
    </p>
  );
}
