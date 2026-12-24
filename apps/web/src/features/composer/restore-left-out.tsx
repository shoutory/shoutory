import { Trans } from "@lingui/react/macro";
import { Link } from "react-router";
import { isolate } from "../../ui/dir-text";

interface Props {
  /** The channels this press leaves alone because a restore holds them. */
  readonly channels: readonly string[];
  readonly nameOf: (channelId: string) => string;
  readonly postPath: string;
}

// A held channel may have been sent already, so it is answered for on the post's page, not scheduled from here.
export function RestoreLeftOut({ channels, nameOf, postPath }: Props) {
  return channels.map((channelId) => {
    const channel = isolate(nameOf(channelId));
    return (
      <p key={channelId} data-testid="restore-left-out">
        <Trans id="composer.publish.restore_left_out">
          {channel} is held after a restore.{" "}
          <Link to={postPath} className="text-link underline">
            Say on the post page
          </Link>{" "}
          whether it was posted.
        </Trans>
      </p>
    );
  });
}
