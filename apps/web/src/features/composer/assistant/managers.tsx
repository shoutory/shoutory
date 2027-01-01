import { Trans } from "@lingui/react/macro";
import { Link } from "react-router";
import { useCan } from "../../../shell/shell-data";

/** Where the person who manages settings goes, and what anyone else is told. */
export function Managers({ workspace }: { workspace: string }) {
  return useCan(workspace, "settings.manage") ? (
    <Link data-testid="ai-settings-link" to={`/w/${workspace}/settings/agents`} className="link-alone">
      <Trans id="ai.usage.title">AI usage and limits</Trans>
    </Link>
  ) : (
    <p data-testid="ai-ask-manager" className="text-sm">
      <Trans id="ai.write.ask_manager">Ask someone who manages settings.</Trans>
    </p>
  );
}
