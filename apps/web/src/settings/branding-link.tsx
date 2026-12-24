import { Trans } from "@lingui/react/macro";
import { Link } from "react-router";

export function BrandSettingsLink({ workspace }: { workspace: string }) {
  return (
    <Link
      to={`/w/${workspace}/settings/branding`}
      data-testid="brand-settings-link"
      className="inline-flex min-h-6 w-fit pointer-coarse:min-h-11 items-center underline underline-offset-2"
    >
      <Trans id="settings.brand.title">Client branding</Trans>
    </Link>
  );
}
