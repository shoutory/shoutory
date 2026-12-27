import { Trans, useLingui } from "@lingui/react/macro";
import { useId } from "react";
import { Link, useParams } from "react-router";
import { readZone } from "../../account/prefs";
import { NotFoundPage } from "../../pages/system-pages";
import { isUnknownOrganization, useShellData } from "../../shell/shell-data";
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
const ROW_LINK = "inline-flex min-h-6 min-w-6 pointer-coarse:min-h-11 items-center text-link underline";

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

function Row({ row, zone }: { row: ChannelRow; zone: string }) {
  const words = useWords();
  const nameId = useId();
  return (
    <tr data-testid="all-channels-row" data-channel={row.channel_id} data-state={row.connection_state}>
      <th scope="row" className="py-2 pe-5 text-start font-normal">
        <span className="flex min-w-40 max-w-80 items-center gap-3 break-words *:min-w-0">
          <ClientDot colour={row.workspace_colour} />
          <DirText>{row.workspace_name}</DirText>
        </span>
      </th>
      <td className="py-2 pe-5">
        <div className="max-w-80 break-words">
          <Link id={nameId} to={`/w/${row.workspace_id}/channels/${row.channel_id}`} className={ROW_LINK}>
            <DirText>{row.nickname ?? row.display_name}</DirText>
          </Link>
          <span className="block text-sm text-text-muted">
            <DirText>{row.provider_name}</DirText>
          </span>
        </div>
      </td>
      <td className="py-2 pe-5">{words.state.get(row.connection_state) ?? words.unknownState}</td>
      <td className={`py-2 pe-5 ${DATE_CELL}`}>
        <Deadline row={row} zone={zone} />
      </td>
      <td className="py-2">
        <Action row={row} nameId={nameId} />
      </td>
    </tr>
  );
}

function ChannelTable({ rows }: { rows: ChannelRow[] }) {
  const { t } = useLingui();
  const zone = readZone();
  return (
    <div className="relative overflow-x-auto" data-testid="all-clients-channels-scroll">
      <table
        aria-label={t({ id: "all_clients.channels.title", message: "Channels that need you" })}
        className="w-full text-start"
      >
        <thead>
          <tr>
            <th scope="col" className="pe-5 text-start">
              <Trans id="all_clients.col.client">Client</Trans>
            </th>
            <th scope="col" className="pe-5 text-start">
              <Trans id="all_clients.channels.col_channel">Channel</Trans>
            </th>
            <th scope="col" className="pe-5 text-start">
              <Trans id="all_clients.channels.col_state">State</Trans>
            </th>
            <th scope="col" className="pe-5 text-start">
              <Trans id="all_clients.channels.col_deadline">Deadline</Trans>
            </th>
            <th scope="col" className="text-start">
              <Trans id="all_clients.channels.col_action">Action</Trans>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <Row key={row.channel_id} row={row} zone={zone} />
          ))}
        </tbody>
      </table>
    </div>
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
