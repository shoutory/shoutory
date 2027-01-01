import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { readZone } from "../../account/prefs";
import { formatNumber } from "../../i18n/i18n";
import { NotFoundPage } from "../../pages/system-pages";
import { isUnknownOrganization, useShellData } from "../../shell/shell-data";
import { Button, buttonLook } from "../../ui/button";
import { type Column, DataTable } from "../../ui/data-table";
import { Dialog } from "../../ui/dialog";
import { DirText } from "../../ui/dir-text";
import { EmptyState } from "../../ui/empty-state";
import { ListSearch } from "../../ui/list-search";
import { DATE_CELL, LocalizedDateTime, useFormatPrefs } from "../../ui/localized";
import { Select } from "../../ui/select";
import { UNDER_DESK } from "../../ui/use-media-query";
import { useWords } from "../channels/channel-facts";
import { type ClientRow, clientRow, pageOf, usePagedList } from "./all-clients-data";
import { AllClientsFrame, ClientDot, ListBody } from "./all-clients-view";

// One row for each client the person reaches. A figure that cannot be known for a client (no post scheduled, no
// channel checked yet) says "not available" in its own cell, never zero.
const page = pageOf(clientRow);
const ROW_LINK = "inline-flex min-h-6 min-w-6 pointer-coarse:min-h-11 items-center link-alone";

function NotAvailable() {
  return (
    <span className="text-text-muted">
      <Trans id="all_clients.not_available">Not available</Trans>
    </span>
  );
}

function When({ value, zone }: { value: string | null; zone: string }) {
  return value === null ? <NotAvailable /> : <LocalizedDateTime value={new Date(value)} timeZone={zone} />;
}

function Count({ value }: { value: number }) {
  const prefs = useFormatPrefs();
  return <span>{formatNumber(value, prefs)}</span>;
}

function ClientName({ row }: { row: ClientRow }) {
  return (
    <span className="flex min-w-40 max-w-80 items-center gap-3 break-words *:min-w-0">
      <ClientDot colour={row.colour} />
      <Link to={`/w/${row.workspace_id}`} className={ROW_LINK}>
        <DirText>{row.name}</DirText>
      </Link>
    </span>
  );
}

function Health({ value }: { value: ClientRow["channel_health"] }) {
  const words = useWords();
  return (
    <span data-health={value ?? "unknown"}>
      {value === null ? <NotAvailable /> : words.health.get(value)}
    </span>
  );
}

/** A count of what needs the person, so a card shows it only when there is some. */
function count(id: string, header: string, value: (row: ClientRow) => number | null): Column<ClientRow> {
  return {
    id,
    header,
    cell: (row) => {
      const found = value(row);
      return found === null ? <NotAvailable /> : <Count value={found} />;
    },
    leftOutOfCard: (row) => !value(row),
    figure: true,
  };
}

function useClientColumns(zone: string): Column<ClientRow>[] {
  const { t } = useLingui();
  const date = (id: string, header: string, value: (row: ClientRow) => string | null): Column<ClientRow> => ({
    id,
    header,
    className: DATE_CELL,
    cell: (row) => <When value={value(row)} zone={zone} />,
  });
  return [
    {
      id: "client",
      header: t({ id: "all_clients.col.client", message: "Client" }),
      rowHeader: true,
      cell: (row) => <ClientName row={row} />,
    },
    count(
      "needs_check",
      t({ id: "all_clients.col.needs_check", message: "Needs your check" }),
      (row) => row.needs_check,
    ),
    count("failed", t({ id: "all_clients.col.failed", message: "Failed" }), (row) => row.failed),
    count("reconnect", t({ id: "all_clients.col.reconnect", message: "Reconnect" }), (row) => row.reconnect),
    count(
      "approvals",
      t({ id: "all_clients.col.approvals", message: "Approvals waiting" }),
      (row) => row.approvals_waiting,
    ),
    date(
      "next_post",
      t({ id: "all_clients.col.next_post", message: "Next post" }),
      (row) => row.next_post_at,
    ),
    {
      ...date(
        "last_result",
        t({ id: "all_clients.col.last_result", message: "Last result" }),
        (row) => row.last_result_at,
      ),
      leftOutOfCard: () => true,
    },
    {
      id: "health",
      header: t({ id: "all_clients.col.health", message: "Channel health" }),
      cell: (row) => <Health value={row.channel_health} />,
      leftOutOfCard: (row) => row.channel_health === "ok" || row.channel_health === null,
    },
  ];
}

function ClientTable({ rows }: { rows: ClientRow[] }) {
  const { t } = useLingui();
  const columns = useClientColumns(readZone());
  return (
    <DataTable
      label={t({ id: "all_clients.title", message: "All clients" })}
      testId="all-clients-scroll"
      // Eight columns do not fit beside the menu on a tablet.
      cardsAt={UNDER_DESK}
      rows={rows}
      rowId={(row) => row.workspace_id}
      rowProps={(row) => ({ "data-testid": "all-clients-row", "data-workspace": row.workspace_id })}
      columns={columns}
    />
  );
}

// A connect records the channel's health, so a client with nothing to reconnect and no health has no channel. A client
// whose channels may not be seen has neither figure, and nothing is claimed about it.
const hasNoChannel = (row: ClientRow) => row.reconnect === 0 && row.channel_health === null;

/** On an organization's first day: the one thing everything else waits on, in the first client of the list. */
function FirstChannel({ client }: { client: ClientRow }) {
  return (
    <div data-testid="all-clients-first-channel" className="flex flex-col items-start gap-2">
      <p>
        <Trans id="all_clients.first_channel.body">
          No client has a channel yet. Publishing starts once one is connected.
        </Trans>
      </p>
      <Link to={`/w/${client.workspace_id}/channels`} className={`${buttonLook("primary")} text-center`}>
        <span>
          <Trans id="all_clients.first_channel.action">
            Connect a channel in <DirText>{client.name}</DirText>
          </Trans>
        </span>
      </Link>
    </div>
  );
}

// A write started here has no client yet, so the first thing asked is which one; only a client where the person may
// write posts is offered.
function NewPost({ org, leads }: { org: string; leads: boolean }) {
  const { t } = useLingui();
  const navigate = useNavigate();
  const shell = useShellData();
  const [open, setOpen] = useState(false);
  const [chosen, setChosen] = useState("");
  const offered =
    "error" in shell
      ? []
      : shell.workspaces.filter(
          (one) =>
            one.organization_id === org && one.archived_at === null && one.permissions.includes("posts.edit"),
        );
  const none = offered.length === 0;
  return (
    <>
      <Button
        rank={leads ? "quiet" : "primary"}
        data-testid="all-clients-new-post"
        onPress={() => setOpen(true)}
        {...(none
          ? {
              "aria-disabled": true as const,
              reason: t({
                id: "all_clients.new_post.none",
                message: "You cannot write posts in any client.",
              }),
            }
          : {})}
      >
        <Trans id="all_clients.new_post">New post</Trans>
      </Button>
      <Dialog
        title={<Trans id="all_clients.new_post.title">Which client is this post for?</Trans>}
        isOpen={open}
        onOpenChange={setOpen}
      >
        <Select
          label={t({ id: "all_clients.new_post.client", message: "Client" })}
          testId="all-clients-new-post-client"
          value={chosen}
          onChange={setChosen}
          options={offered.map((one) => ({ value: one.id, label: one.name }))}
        />
        <Button
          rank="primary"
          data-testid="all-clients-new-post-go"
          onPress={() => chosen !== "" && void navigate(`/w/${chosen}/posts/new`)}
          {...(chosen === ""
            ? {
                "aria-disabled": true as const,
                reason: t({ id: "all_clients.new_post.choose", message: "Choose a client first." }),
              }
            : {})}
        >
          <Trans id="all_clients.new_post.continue">Continue</Trans>
        </Button>
      </Dialog>
    </>
  );
}

function Clients({ org }: { org: string }) {
  const { t } = useLingui();
  const [q, setQ] = useState("");
  const path = `/api/v1/organizations/${org}/all-clients${q === "" ? "" : `?q=${encodeURIComponent(q)}`}`;
  const list = usePagedList(page, path);
  const navigate = useNavigate();
  const { state } = list;
  // Only the whole list can say that no client has a channel.
  const firstDay =
    q === "" && state.status === "ready" && state.next === null && state.rows.every(hasNoChannel)
      ? state.rows[0]
      : undefined;
  return (
    <AllClientsFrame title={<Trans id="all_clients.title">All clients</Trans>}>
      {firstDay === undefined ? null : <FirstChannel client={firstDay} />}
      <div className="flex flex-wrap items-center gap-3">
        <NewPost org={org} leads={firstDay !== undefined} />
      </div>
      <ListSearch
        label={t({ id: "all_clients.search", message: "Search clients by name" })}
        testId="all-clients-search"
        q={q}
        pending={list.pending}
        onSearch={setQ}
      >
        <ListBody
          state={list.state}
          what={<Trans id="all_clients.load.what">We could not load your clients</Trans>}
          loading={<Trans id="all_clients.loading">Loading your clients</Trans>}
          retry={list.retry}
          showMore={list.showMore}
          empty={
            q === "" ? (
              <EmptyState
                kind="first-use"
                title={<Trans id="all_clients.empty.title">No clients yet</Trans>}
                action={{
                  label: t({ id: "org.clients.add_first", message: "Add your first client" }),
                  onPress: () => void navigate(`/o/${org}/clients`),
                  testId: "all-clients-add-first",
                }}
              >
                <Trans id="all_clients.empty.body">
                  A client is a workspace with its own channels, calendar and approvals.
                </Trans>
              </EmptyState>
            ) : (
              <EmptyState
                kind="filtered-out"
                title={<Trans id="all_clients.empty.filtered">No client matches that name</Trans>}
                onClearFilters={() => setQ("")}
              />
            )
          }
        >
          {(rows) => <ClientTable rows={rows} />}
        </ListBody>
      </ListSearch>
    </AllClientsFrame>
  );
}

export function AllClientsPage() {
  const { org = "" } = useParams();
  const shell = useShellData();
  if (isUnknownOrganization(shell, org)) return <NotFoundPage />;
  return <Clients key={org} org={org} />;
}
