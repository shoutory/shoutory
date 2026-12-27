import { Trans, useLingui } from "@lingui/react/macro";
import { IMPORT_LIMITS } from "@shoutory/core/import/columns";
import type { ReactNode } from "react";
import { DirText, nameList } from "../../ui/dir-text";
import { LoadingStatus } from "../../ui/loading-status";
import {
  type Channel,
  type DeclaredSetting,
  type ProviderInfo,
  useProviders,
} from "../channels/channel-facts";

interface Column {
  name: string;
  required: boolean;
  format: ReactNode;
}

const { urlsPerRow } = IMPORT_LIMITS;

const Example = ({ children }: { children: string }) => (
  <code className="font-mono text-sm" dir="ltr">
    {children}
  </code>
);

const COLUMNS: readonly Column[] = [
  {
    name: "channels",
    required: true,
    format: <Trans id="import.help.channels">Channel ids from the list below, with ; between them</Trans>,
  },
  {
    name: "local_date",
    required: false,
    format: (
      <Trans id="import.help.date">
        The date as YYYY-MM-DD, for example 2030-01-31. Leave the date and the time empty to take the next
        free slot of the queue that holds all the channels of the row.
      </Trans>
    ),
  },
  {
    name: "local_time",
    required: false,
    format: <Trans id="import.help.time">The time as HH:MM on a 24-hour clock, for example 09:30</Trans>,
  },
  {
    name: "text",
    required: false,
    format: <Trans id="import.help.text">The text of the post. A post needs text or a file.</Trans>,
  },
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
  {
    name: "link",
    required: false,
    format: (
      <>
        <Trans id="import.help.link">A link kept at the end of the text. For example:</Trans>{" "}
        <Example>https://example.com/offer</Example>
      </>
    ),
  },
  {
    name: "title",
    required: false,
    format: (
      <>
        <Trans id="import.help.title_column">
          A title, for the channels whose platform takes one (listed below). For example:
        </Trans>{" "}
        <Example>Spring sale</Example>
      </>
    ),
  },
  {
    name: "alt_text",
    required: false,
    format: (
      <>
        <Trans id="import.help.alt">
          A description of the files for people who cannot see them. Leave it empty and each file takes its
          description from the library. For example:
        </Trans>{" "}
        <Example>A red kettle on a table</Example>
      </>
    ),
  },
  {
    name: "first_comment",
    required: false,
    format: (
      <>
        <Trans id="import.help.first_comment">
          A first comment, for the channels whose platform takes one (listed below). For example:
        </Trans>{" "}
        <Example>More in the link above</Example>
      </>
    ),
  },
  {
    name: "media_urls",
    required: false,
    format: (
      <>
        <Trans id="import.help.media_urls">
          Up to {urlsPerRow} public links to images or videos, with ; between them. They are fetched when you
          review the file. For example:
        </Trans>{" "}
        <Example>https://example.com/a.jpg;https://example.com/b.jpg</Example>
      </>
    ),
  },
  {
    name: "setting.<key>",
    required: false,
    format: (
      <>
        <Trans id="import.help.setting">
          One column for each setting of a platform, such as setting.visibility (listed below). Write the
          value the platform takes. For example:
        </Trans>{" "}
        <Example>unlisted</Example>
      </>
    ),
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

function SettingValue({ setting }: { setting: DeclaredSetting }) {
  const { t } = useLingui();
  const fallback = String(setting.default);
  if (setting.type === "boolean") {
    return t({ id: "import.help.setting_boolean", message: `true or false. Default: ${fallback}` });
  }
  if (setting.type === "number") {
    return t({ id: "import.help.setting_number", message: `A whole number. Default: ${fallback}` });
  }
  if (setting.allowed !== null) {
    const values = setting.allowed.join(", ");
    return t({ id: "import.help.setting_choice", message: `One of: ${values}. Default: ${fallback}` });
  }
  if (fallback === "") return t({ id: "import.help.setting_text_free", message: "Text." });
  return t({ id: "import.help.setting_text", message: `Text. Default: ${fallback}` });
}

interface Connected {
  channel: Channel;
  info: ProviderInfo;
}

const connectedWith = (channels: readonly Channel[], providers: ReadonlyMap<string, ProviderInfo>) =>
  channels.flatMap((channel): Connected[] => {
    const info = providers.get(channel.provider_id);
    return channel.connection_state === "connected" && info ? [{ channel, info }] : [];
  });

const nameOf = (channel: Channel) => channel.nickname ?? channel.display_name;

function ChannelSettings({ connected }: { connected: readonly Connected[] }) {
  const declaring = connected.filter(({ info }) => info.settings.length > 0);
  if (declaring.length === 0) return null;
  return (
    <ul className="flex flex-col gap-3" data-testid="import-settings">
      {declaring.map(({ channel, info }) => (
        <li key={channel.id} className="flex flex-col gap-1">
          <DirText>{nameOf(channel)}</DirText>
          <ul className="flex flex-col gap-1 ps-5">
            {info.settings.map((setting) => (
              <li key={setting.key} className="flex flex-wrap items-baseline gap-x-3">
                <code className="font-mono text-sm" dir="ltr">
                  {`setting.${setting.key}`}
                </code>
                <span>
                  <SettingValue setting={setting} />
                </span>
              </li>
            ))}
          </ul>
        </li>
      ))}
    </ul>
  );
}

function NamedColumns({ connected }: { connected: readonly Connected[] }) {
  const { t } = useLingui();
  const takers = (key: string) =>
    connected.filter(({ info }) => info.settings.some((setting) => setting.key === key));
  const titled = takers("title");
  const commented = takers("first_comment");
  const titles = nameList(titled.map(({ channel }) => nameOf(channel)));
  const comments = nameList(commented.map(({ channel }) => nameOf(channel)));
  return (
    <div className="flex flex-col gap-1">
      <p data-testid="import-title-channels" data-count={titled.length}>
        {titled.length === 0
          ? t({ id: "import.help.title_none", message: "No connected channel takes the title column." })
          : t({ id: "import.help.title_some", message: `Channels that take the title column: ${titles}` })}
      </p>
      <p data-testid="import-first-comment-channels" data-count={commented.length}>
        {commented.length === 0
          ? t({
              id: "import.help.first_comment_none",
              message: "No connected channel takes the first_comment column.",
            })
          : t({
              id: "import.help.first_comment_some",
              message: `Channels that take the first_comment column: ${comments}`,
            })}
      </p>
    </div>
  );
}

function Settings({ workspace, channels }: { workspace: string; channels: Channels }) {
  const { names, ended } = useProviders(workspace);
  if (!ended || names.size === 0 || !channels) return null;
  const connected = connectedWith(channels, names);
  if (connected.length === 0) return null;
  return (
    <>
      <h2 className="text-sm font-medium">
        <Trans id="import.help.settings_title">Settings of your channels</Trans>
      </h2>
      <ChannelSettings connected={connected} />
      <NamedColumns connected={connected} />
    </>
  );
}

/** What a person needs to write the file: the saving steps, each column, the ids of the workspace's channels and the settings they take. */
export function HelpPanel({ workspace, channels }: { workspace: string; channels: Channels }) {
  return (
    <details className="rounded-md border border-border-control px-5 py-4" data-testid="import-help">
      <summary className="min-h-6 pointer-coarse:min-h-11 cursor-pointer text-md font-medium">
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
        <h2 className="text-sm font-medium">
          <Trans id="import.help.channels_title">Your channels</Trans>
        </h2>
        <ChannelIds channels={channels} />
        <Settings workspace={workspace} channels={channels} />
      </div>
    </details>
  );
}
