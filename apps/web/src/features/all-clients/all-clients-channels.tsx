import { Trans, useLingui } from "@lingui/react/macro";
import { Link, useParams } from "react-router";
import { readZone } from "../../account/prefs";
import { NotFoundPage } from "../../pages/system-pages";
import { isUnknownOrganization, useShellData } from "../../shell/shell-data";
import { type Column, DataTable } from "../../ui/data-table";
import { DirText } from "../../ui/dir-text";
import { EmptyState } from "../../ui/empty-state";
import { DATE_CELL, LocalizedDateTime } from "../../ui/localized";
import { dateOf, RECONNECTABLE, useWords } from "../channels/channel-facts";
import { Reconnect } from "../channels/connect-start";
import { type ChannelRow, channelRow, pageOf, usePagedList } from "./all-clients-data";
import { AllClientsFrame, ClientDot, ListBody } from "./all-clients-view";

// The channels of the person's clients that need someone: waiting for a reconnect before their deadline, or connected
// with access that ends within 7 days and cannot renew itself. Reconnecting starts in the row's own client.
const page = pageOf(channelRow);
const ROW_LINK = "inline-flex min-h-6 min-w-6 pointer-coarse:min-h-11 items-center link-alone";

function Deadline({ row, zone }: { row: ChannelRow; zone: string }) {
  const waiting = RECONNECTABLE.has(row.connection_state);
  const date = dateOf(waiting ? row.reconnect_deadline : row.token_expires_at);
  if (date === null) return <Trans id="all_clients.channels.no_deadline">No deadline</Trans>;
  return waiting ? (
    <Trans id="channels.hub.deadline">
      Reconnect by <LocalizedDateTime value={date} timeZone={zone} />
    </Trans>
  ) : (
    <Trans id="all_clients.channels.expires">
      Access ends <LocalizedDateTime value={date} timeZone={zone} />
    </Trans>
  );
}

function Action({ row, nameId }: { row: ChannelRow; nameId: string }) {
  if (!row.can_reconnect) {
    return (
      <span className="text-sm text-text-muted">
        <Trans id="all_clients.channels.cannot">
          You cannot reconnect channels in <DirText>{row.workspace_name}</DirText>.
        </Trans>
      </span>
    );
  }
  if (row.secret_kind !== null) {
    return (
      <Link to={`/w/${row.workspace_id}/channels/${row.channel_id}`} className={ROW_LINK}>
        <Trans id="all_clients.channels.open">Open the channel to reconnect</Trans>
      </Link>
    );
  }
  return (
    <Reconnect
      ws={row.workspace_id}
      providerId={row.provider_id}
      channelId={row.channel_id}
      nameId={nameId}
    />
  );
}

/** The channel's link names its action too, which sits in another cell of the row. */
const nameIdOf = (row: ChannelRow) => `channel-name-${row.channel_id}`;

function ChannelName({ row }: { row: ChannelRow }) {
  return (
    <div className="max-w-80 break-words">
      <Link id={nameIdOf(row)} to={`/w/${row.workspace_id}/channels/${row.channel_id}`} className={ROW_LINK}>
        <DirText>{row.nickname ?? row.display_name}</DirText>
      </Link>
      <span className="block text-sm text-text-muted">
        <DirText>{row.provider_name}</DirText>
      </span>
    </div>
  );
}

function ChannelTable({ rows }: { rows: ChannelRow[] }) {
  const { t } = useLingui();
  const words = useWords();
  const zone = readZone();
  const columns: Column<ChannelRow>[] = [
    {
      id: "client",
      header: t({ id: "all_clients.col.client", message: "Client" }),
      rowHeader: true,
      cell: (row) => (
        <span className="flex min-w-40 max-w-80 items-center gap-3 break-words *:min-w-0">
          <ClientDot colour={row.workspace_colour} />
          <DirText>{row.workspace_name}</DirText>
        </span>
      ),
    },
    {
      id: "channel",
      header: t({ id: "all_clients.channels.col_channel", message: "Channel" }),
      cell: (row) => <ChannelName row={row} />,
    },
    {
      id: "state",
      header: t({ id: "all_clients.channels.col_state", message: "State" }),
      cell: (row) => words.state.get(row.connection_state) ?? words.unknownState,
    },
    {
      id: "deadline",
      header: t({ id: "all_clients.channels.col_deadline", message: "Deadline" }),
      className: DATE_CELL,
      cell: (row) => <Deadline row={row} zone={zone} />,
    },
    {
      id: "action",
      header: t({ id: "all_clients.channels.col_action", message: "Action" }),
      cell: (row) => <Action row={row} nameId={nameIdOf(row)} />,
    },
  ];
  return (
    <DataTable
      label={t({ id: "all_clients.channels.title", message: "Channels that need you" })}
      testId="all-clients-channels-scroll"
      rows={rows}
      rowId={(row) => row.channel_id}
      rowProps={(row) => ({
        "data-testid": "all-channels-row",
        "data-channel": row.channel_id,
        "data-state": row.connection_state,
      })}
      columns={columns}
    />
  );
}

function Channels({ org }: { org: string }) {
  const list = usePagedList(page, `/api/v1/organizations/${org}/all-clients/channels`);
  const truncated = list.state.status === "ready" && list.state.truncated;
  return (
    <AllClientsFrame title={<Trans id="all_clients.channels.title">Channels that need you</Trans>}>
      <ListBody
        state={list.state}
        what={<Trans id="all_clients.channels.load.what">We could not load the channels</Trans>}
        loading={<Trans id="all_clients.channels.loading">Loading the channels</Trans>}
        retry={list.retry}
        showMore={list.showMore}
        empty={
          <EmptyState
            kind="cleared"
            title={<Trans id="all_clients.channels.empty.title">All channels are connected</Trans>}
          >
            <Trans id="all_clients.channels.empty.body">
              No channel of your clients is waiting for a reconnect or about to lose its access.
            </Trans>
          </EmptyState>
        }
      >
        {(rows) => (
          <>
            <ChannelTable rows={rows} />
            {truncated ? (
              <p role="status" data-testid="all-channels-truncated" className="text-sm">
                <Trans id="all_clients.channels.truncated">
                  There are more channels than are shown. Open a client to see all of its channels.
                </Trans>
              </p>
            ) : null}
          </>
        )}
      </ListBody>
    </AllClientsFrame>
  );
}

export function AllChannelsPage() {
  const { org = "" } = useParams();
  const shell = useShellData();
  if (isUnknownOrganization(shell, org)) return <NotFoundPage />;
  return <Channels key={org} org={org} />;
}
