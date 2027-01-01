import { Trans } from "@lingui/react/macro";
import { Link } from "react-router";
import { useLoad } from "../../../account/use-load";
import { Button } from "../../../ui/button";
import { Card } from "../../../ui/card";
import { DirText } from "../../../ui/dir-text";
import { LoadingStatus } from "../../../ui/loading-status";
import { type Preset, presetList, presetsPath } from "../../links/links-data";
import { LoadFailure } from "./helper-parts";

/** The UTM presets of the workspace: one press adds a preset's parameters to the links of the text being edited. */
export function UtmPanel({ workspace, onUse }: { workspace: string; onUse: (preset: Preset) => void }) {
  const loaded = useLoad(presetList, presetsPath(workspace));
  if (loaded.state.status === "failed")
    return <LoadFailure error={loaded.state.error} onRetry={loaded.reload} />;
  if (loaded.state.status === "loading") {
    return (
      <LoadingStatus
        shape="rows"
        label={<Trans id="composer.helpers.utm.loading">Loading UTM presets</Trans>}
        retry={loaded.reload}
        reserve="min-h-24"
      />
    );
  }
  const presets = loaded.state.data.items;
  return (
    <div className="flex flex-col gap-3" data-testid="utm-panel">
      <p className="text-sm text-text-muted">
        <Trans id="composer.helpers.utm.hint">
          Adds the preset's parameters to the links in the text you are editing. A link that already has a
          utm_ parameter keeps it.
        </Trans>
      </p>
      {presets.length === 0 ? (
        <p data-testid="utm-empty">
          <Trans id="composer.helpers.utm.empty">
            There are no UTM presets yet. Create one on the{" "}
            <Link to={`/w/${workspace}/utm-presets`} className="link">
              UTM presets page
            </Link>
            .
          </Trans>
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {presets.map((preset) => (
            <Card
              as="li"
              key={preset.id}
              data-testid="utm-preset"
              className="flex flex-wrap items-center justify-between gap-3"
            >
              <div className="flex flex-col">
                <DirText>{preset.name}</DirText>
                <span dir="ltr" className="text-sm text-text-muted">
                  {`${preset.source} / ${preset.medium} / ${preset.campaign}`}
                </span>
              </div>
              <Button data-testid="utm-use" onPress={() => onUse(preset)}>
                <Trans id="composer.helpers.utm.use">
                  Use <DirText>{preset.name}</DirText>
                </Trans>
              </Button>
            </Card>
          ))}
        </ul>
      )}
    </div>
  );
}
