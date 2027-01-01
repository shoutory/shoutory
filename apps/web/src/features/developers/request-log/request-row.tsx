import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { readZone } from "../../../account/prefs";
import type { Column } from "../../../ui/data-table";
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

export function useRequestColumns(): Column<CallRow>[] {
  const { t } = useLingui();
  return [
    {
      id: "when",
      header: t({ id: "request_log.col.when", message: "When" }),
      className: "whitespace-nowrap",
      cell: (row) => <LocalizedDateTime value={new Date(row.at)} timeZone={readZone()} />,
    },
    {
      id: "who",
      header: t({ id: "request_log.col.who", message: "Who" }),
      cell: (row) => <Who principal={row.principal} />,
    },
    {
      id: "call",
      header: t({ id: "request_log.col.call", message: "Call" }),
      cell: (row) => <What row={row} />,
    },
    {
      id: "status",
      header: t({ id: "request_log.col.status", message: "Status" }),
      cell: (row) => (
        <span data-testid="request-status">
          <DirText dir="ltr">{row.status}</DirText>
        </span>
      ),
    },
    {
      id: "duration",
      header: t({ id: "request_log.col.duration", message: "Time taken" }),
      className: "whitespace-nowrap",
      cell: (row) => (
        <span data-testid="request-duration">
          <Trans id="request_log.took">
            <LocalizedNumber value={row.duration_ms} /> ms
          </Trans>
        </span>
      ),
    },
    {
      id: "request",
      header: t({ id: "request_log.col.request", message: "Request id" }),
      className: "font-mono",
      cell: (row) => (
        <span data-testid="request-id">
          <DirText dir="ltr">{row.request_id}</DirText>
        </span>
      ),
    },
  ];
}
