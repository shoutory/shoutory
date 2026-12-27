import { Trans } from "@lingui/react/macro";
import { useEffect, useState } from "react";
import { z } from "zod";
import { formatBytes } from "../../admin/figure-format";
import { request } from "../../http/client";
import { useCan } from "../../shell/shell-data";
import { DirText } from "../../ui/dir-text";
import { useFormatPrefs } from "../../ui/localized";

const usageSchema = z.object({ used_bytes: z.number(), max_bytes: z.number().nullable() });
type Usage = z.infer<typeof usageSchema>;

/** From this share of the cap on, the line says the space is nearly used up. */
const NEAR_SHARE = 0.9;

const stateOf = ({ used_bytes, max_bytes }: Usage) => {
  if (max_bytes === null) return "no-cap";
  if (used_bytes >= max_bytes) return "full";
  return used_bytes >= max_bytes * NEAR_SHARE ? "near" : "ok";
};

function Words({ usage }: { usage: Usage }) {
  const prefs = useFormatPrefs();
  const used = <DirText>{formatBytes(usage.used_bytes, prefs)}</DirText>;
  if (usage.max_bytes === null) return <Trans id="media.usage.no_cap">{used} used. There is no limit.</Trans>;
  const max = <DirText>{formatBytes(usage.max_bytes, prefs)}</DirText>;
  if (stateOf(usage) === "full")
    return (
      <Trans id="media.usage.full">
        {used} of {max} used. The space is full, so new files are refused.
      </Trans>
    );
  if (stateOf(usage) === "near")
    return (
      <Trans id="media.usage.near">
        {used} of {max} used. The space is nearly full.
      </Trans>
    );
  return (
    <Trans id="media.usage.ok">
      {used} of {max} used
    </Trans>
  );
}

// Read again whenever the number of files on the page changes, since that is when what they use changes.
function UsageLine({ ws, files }: { ws: string; files: number }) {
  const [read, setRead] = useState<Usage | "failed">();
  // biome-ignore lint/correctness/useExhaustiveDependencies: `files` asks for a new read.
  useEffect(() => {
    let live = true;
    request(usageSchema, `/api/v1/workspaces/${ws}/storage`).then(
      (usage) => live && setRead(usage),
      () => live && setRead("failed"),
    );
    return () => {
      live = false;
    };
  }, [ws, files]);
  if (read === undefined) return null;
  if (read === "failed")
    return (
      <p className="text-sm text-text-muted">
        <Trans id="media.usage.failed">We could not read how much space is used.</Trans>
      </p>
    );
  return (
    <p data-testid="media-usage" data-state={stateOf(read)} className="text-sm text-text-muted">
      <Words usage={read} />
    </p>
  );
}

export function MediaUsage({ ws, files }: { ws: string; files: number }) {
  return useCan(ws, "settings.manage") ? <UsageLine ws={ws} files={files} /> : null;
}
