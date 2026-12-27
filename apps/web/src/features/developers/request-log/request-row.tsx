import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { readZone } from "../../../account/prefs";
import { DirText } from "../../../ui/dir-text";
import { LocalizedDateTime, LocalizedNumber } from "../../../ui/localized";
import type { CallRow, Principal } from "./request-log-data";

const KINDS = {
  api_key: msg({ id: "request_log.kind.api_key", message: "API key" }),
  app: msg({ id: "request_log.kind.app", message: "Connected app" }),
  removed: msg({ id: "request_log.kind.removed", message: "Removed key or app" }),
} as const;

/** The words for a caller. One with no name is gone, whatever it was. */
export const kindWords = (principal: Principal) =>
  principal.name === null ? KINDS.removed : KINDS[principal.kind];

function Who({ principal }: { principal: Principal }) {
  const { i18n } = useLingui();
  return (
    <div data-testid="request-principal" className="flex flex-col">
      {principal.name === null ? null : <DirText>{principal.name}</DirText>}
      <span className="text-sm text-text-muted">{i18n._(kindWords(principal))}</span>
    </div>
  );
}

function What({ row }: { row: CallRow }) {
  return (
    <div className="flex min-w-48 flex-col items-start gap-1">
      <code dir="ltr" data-testid="request-route" className="max-w-80 break-words font-mono text-sm">
        {row.method} {row.route}
      </code>
      {row.tool === null ? null : (
        <p data-testid="request-tool" className="text-sm">
          <Trans id="request_log.tool">Tool</Trans> <DirText dir="ltr">{row.tool}</DirText>
        </p>
      )}
      {row.deprecation === undefined ? null : (
        <p data-testid="request-deprecated" className="rounded-md bg-surface-2 px-2 py-1 text-sm">
          <Trans id="request_log.deprecated">Deprecated. It is removed on</Trans>{" "}
          <LocalizedDateTime value={new Date(row.deprecation.sunset)} timeZone={readZone()} />
          <span className="block">
            <Trans id="request_log.replacement">Use instead:</Trans>{" "}
            <DirText dir="ltr">{row.deprecation.replacement}</DirText>
          </span>
        </p>
      )}
    </div>
  );
}

export function RequestRow({ row }: { row: CallRow }) {
  return (
    <tr data-testid="request-row" data-status={row.status} className="border-b border-border align-top">
      <td className="p-2 whitespace-nowrap">
        <LocalizedDateTime value={new Date(row.at)} timeZone={readZone()} />
      </td>
      <td className="p-2">
        <Who principal={row.principal} />
      </td>
      <td className="p-2">
        <What row={row} />
      </td>
      <td className="p-2" data-testid="request-status">
        <DirText dir="ltr">{row.status}</DirText>
      </td>
      <td className="p-2 whitespace-nowrap" data-testid="request-duration">
        <Trans id="request_log.took">
          <LocalizedNumber value={row.duration_ms} /> ms
        </Trans>
      </td>
      <td className="p-2 font-mono text-sm" data-testid="request-id">
        <DirText dir="ltr">{row.request_id}</DirText>
      </td>
    </tr>
  );
}
