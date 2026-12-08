import { Trans, useLingui } from "@lingui/react/macro";
import type { ReactNode } from "react";
import { DirText } from "../../ui/dir-text";
import { LoadingStatus } from "../../ui/loading-status";
import type { Channel } from "../channels/channel-facts";

interface Column {
  name: string;
  required: boolean;
  format: ReactNode;
}

const COLUMNS: readonly Column[] = [
  {
    name: "channels",
    required: true,
    format: <Trans id="import.help.channels">Channel ids from the list below, with ; between them</Trans>,
  },
  {
    name: "local_date",
    required: true,
    format: <Trans id="import.help.date">The date as YYYY-MM-DD, for example 2030-01-31</Trans>,
  },
  {
    name: "local_time",
    required: true,
    format: <Trans id="import.help.time">The time as HH:MM on a 24-hour clock, for example 09:30</Trans>,
  },
  { name: "text", required: true, format: <Trans id="import.help.text">The text of the post</Trans> },
  {
    name: "time_zone",
    required: false,
    format: (
      <Trans id="import.help.zone">
        A time zone name such as Europe/Berlin. Empty means the zone of the workspace.
      </Trans>
    ),
  },
  {
    name: "fold",
    required: false,
    format: (
      <Trans id="import.help.fold">
        earlier or later, only for a time that happens twice when the clocks go back
      </Trans>
    ),
  },
  {
    name: "media_ids",
    required: false,
    format: <Trans id="import.help.media">Ids of files in your library, with ; between them</Trans>,
  },
  {
    name: "labels",
    required: false,
    format: (
      <Trans id="import.help.labels">
        Label names with ; between them, up to 10. A name that contains ; cannot be used.
      </Trans>
    ),
  },
  {
    name: "campaign",
    required: false,
    format: <Trans id="import.help.campaign">The name of one campaign</Trans>,
  },
];

function ColumnTable() {
  const { t } = useLingui();
  const label = t({ id: "import.help.caption", message: "Columns of the file" });
  return (
    <section
      className="relative overflow-x-auto"
      aria-label={label}
      // A scroll box is a tab stop, so a keyboard user can scroll a wide table.
      // biome-ignore lint/a11y/noNoninteractiveTabindex: the labelled region must be reachable to scroll it
      tabIndex={0}
      data-testid="import-columns-scroll"
    >
      <table className="w-full text-start" data-testid="import-columns">
        <caption className="sr-only">{label}</caption>
        <thead>
          <tr>
            <th scope="col" className="pe-5 text-start">
              <Trans id="import.help.col_name">Column</Trans>
            </th>
            <th scope="col" className="pe-5 text-start">
              <Trans id="import.help.col_need">Needed</Trans>
            </th>
            <th scope="col" className="text-start">
              <Trans id="import.help.col_format">What to write</Trans>
            </th>
          </tr>
        </thead>
        <tbody>
          {COLUMNS.map((column) => (
            <tr key={column.name} className="align-top">
              <th scope="row" className="pe-5 text-start font-mono font-normal" dir="ltr">
                {column.name}
              </th>
              <td className="pe-5">
                {column.required ? (
                  <Trans id="import.help.required">Required</Trans>
                ) : (
                  <Trans id="import.help.optional">Optional</Trans>
                )}
              </td>
              <td>{column.format}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/** `undefined` while the channels load and `null` when they could not be loaded. */
type Channels = readonly Channel[] | null | undefined;

function ChannelIds({ channels }: { channels: Channels }) {
  if (channels === undefined) {
    return <LoadingStatus shape="rows" label={<Trans id="system.loading">Loading</Trans>} />;
  }
  if (channels === null) {
    return (
      <p data-testid="import-channels-failed" role="status" className="text-text-muted">
        <Trans id="import.help.channels_failed">
          We could not load your channels, so their ids are not listed. Reload the page to try again.
        </Trans>
      </p>
    );
  }
  if (channels.length === 0) {
    return (
      <p className="text-text-muted">
        <Trans id="import.help.channels_none">This workspace has no channels yet. Connect one first.</Trans>
      </p>
    );
  }
  return (
    <ul className="flex flex-col gap-2" data-testid="import-channel-ids">
      {channels.map((channel) => (
        <li key={channel.id} className="flex flex-wrap items-baseline gap-x-3">
          <DirText>{channel.nickname ?? channel.display_name}</DirText>
          <code className="select-all font-mono text-sm" dir="ltr">
            {channel.id}
          </code>
        </li>
      ))}
    </ul>
  );
}

/** What a person needs to write the file: the saving steps, each column and the ids of the workspace's channels. */
export function HelpPanel({ channels }: { channels: Channels }) {
  return (
    <details className="rounded-md border border-border-control px-5 py-4" data-testid="import-help">
      <summary className="min-h-6 cursor-pointer text-md font-medium">
        <Trans id="import.help.title">How to write the file</Trans>
      </summary>
      <div className="mt-4 flex flex-col gap-4">
        <p>
          <Trans id="import.help.save">
            Only CSV files are read. In Excel choose Save As, then CSV UTF-8. In Google Sheets choose
            Download, then Comma-separated values. The first row names the columns, as in the template.
          </Trans>
        </p>
        <ColumnTable />
        <h3 className="text-sm font-medium">
          <Trans id="import.help.channels_title">Your channels</Trans>
        </h3>
        <ChannelIds channels={channels} />
      </div>
    </details>
  );
}
