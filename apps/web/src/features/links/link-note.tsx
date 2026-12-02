import { Trans } from "@lingui/react/macro";

/** Said under a scheduled, sent or queued post when the shortener left links as written. */
export function LinkNote({ count }: { count: number }) {
  if (count === 0) return null;
  return (
    <p data-testid="link-warning">
      <Trans id="composer.publish.links_kept">
        Some links could not be shortened and stay as written. The post is scheduled.
      </Trans>
    </p>
  );
}
