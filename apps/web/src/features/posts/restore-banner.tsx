import { Trans } from "@lingui/react/macro";
import { Link, useParams } from "react-router";
import { useShellData } from "../../shell/shell-data";
import { Banner } from "../../ui/banner";

/** What every screen of a restored workspace shows until someone has checked the coming posts. */
export function RestoreBanner() {
  const { ws } = useParams();
  const data = useShellData();
  const current = "error" in data ? undefined : data.workspaces.find((one) => one.id === ws);
  if (!current?.restore_hold_at) return null;
  return (
    <Banner tone="attention" announce={false}>
      <div data-testid="restore-banner" className="flex flex-col items-start gap-2">
        {current.permissions.includes("publish.resolve") ? (
          <>
            <p>
              <Trans id="restore.banner">
                Restored from a backup. Nothing is posted until you check the coming posts.
              </Trans>
            </p>
            <p>
              <Trans id="restore.banner_early">
                A post you sent early after the backup may show as still waiting.
              </Trans>
            </p>
            <Link
              to={`/w/${current.id}/restore-hold`}
              data-testid="restore-banner-link"
              className="inline-flex min-h-6 pointer-coarse:min-h-11 items-center text-link underline"
            >
              <Trans id="restore.banner_link">See the coming posts</Trans>
            </Link>
          </>
        ) : (
          <p>
            <Trans id="restore.banner_member">
              Restored from a backup. Nothing is posted until an admin checks the coming posts.
            </Trans>
          </p>
        )}
      </div>
    </Banner>
  );
}
