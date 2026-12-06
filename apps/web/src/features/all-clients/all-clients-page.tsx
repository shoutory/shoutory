import { Trans, useLingui } from "@lingui/react/macro";
import { ROLE_PERMISSIONS } from "@shoutory/core/authz";
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { readZone } from "../../account/prefs";
import { formatNumber } from "../../i18n/i18n";
import { NotFoundPage } from "../../pages/system-pages";
import { isUnknownOrganization, useShellData } from "../../shell/shell-data";
import { Button } from "../../ui/button";
import { Dialog } from "../../ui/dialog";
import { DirText } from "../../ui/dir-text";
import { EmptyState } from "../../ui/empty-state";
import { ListSearch } from "../../ui/list-search";
import { LocalizedDateTime, useFormatPrefs } from "../../ui/localized";
import { Select } from "../../ui/select";
import { useWords } from "../channels/channel-facts";
import { type ClientRow, clientRow, pageOf, usePagedList } from "./all-clients-data";
import { AllClientsFrame, ClientDot, ListBody } from "./all-clients-view";

// One row for each client the person reaches. A figure that cannot be known for a client (no post scheduled, no
// channel checked yet) says "not available" in its own cell, never zero.
const page = pageOf(clientRow);
const ROW_LINK = "inline-flex min-h-6 min-w-6 pointer-coarse:min-h-11 items-center text-link underline";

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

function Row({ row, zone }: { row: ClientRow; zone: string }) {
  const words = useWords();
  return (
    <tr data-testid="all-clients-row" data-workspace={row.workspace_id}>
      <th scope="row" className="py-2 pe-5 text-start font-normal wrap-anywhere">
        <span className="flex items-center gap-3">
          <ClientDot colour={row.colour} />
          <Link to={`/w/${row.workspace_id}`} className={ROW_LINK}>
            <DirText>{row.name}</DirText>
          </Link>
        </span>
      </th>
      <td className="py-2 pe-5">
        <Count value={row.needs_check} />
      </td>
      <td className="py-2 pe-5">
        <Count value={row.failed} />
      </td>
      <td className="py-2 pe-5">
        {row.reconnect === null ? <NotAvailable /> : <Count value={row.reconnect} />}
      </td>
      <td className="py-2 pe-5">
        <Count value={row.approvals_waiting} />
      </td>
      <td className="py-2 pe-5">
        <When value={row.next_post_at} zone={zone} />
      </td>
      <td className="py-2 pe-5">
        <When value={row.last_result_at} zone={zone} />
      </td>
      <td className="py-2" data-health={row.channel_health ?? "unknown"}>
        {row.channel_health === null ? <NotAvailable /> : words.health.get(row.channel_health)}
      </td>
    </tr>
  );
}

function ClientTable({ rows }: { rows: ClientRow[] }) {
  const { t } = useLingui();
  const zone = readZone();
  return (
    <div className="relative overflow-x-auto" data-testid="all-clients-scroll">
      <table
        aria-label={t({ id: "all_clients.title", message: "All clients" })}
        className="w-full text-start"
      >
        <thead>
          <tr>
            <th scope="col" className="pe-5 text-start">
              <Trans id="all_clients.col.client">Client</Trans>
            </th>
            <th scope="col" className="pe-5 text-start">
              <Trans id="all_clients.col.needs_check">Needs your check</Trans>
            </th>
            <th scope="col" className="pe-5 text-start">
              <Trans id="all_clients.col.failed">Failed</Trans>
            </th>
            <th scope="col" className="pe-5 text-start">
              <Trans id="all_clients.col.reconnect">Reconnect</Trans>
            </th>
            <th scope="col" className="pe-5 text-start">
              <Trans id="all_clients.col.approvals">Approvals waiting</Trans>
            </th>
            <th scope="col" className="pe-5 text-start">
              <Trans id="all_clients.col.next_post">Next post</Trans>
            </th>
            <th scope="col" className="pe-5 text-start">
              <Trans id="all_clients.col.last_result">Last result</Trans>
            </th>
            <th scope="col" className="text-start">
              <Trans id="all_clients.col.health">Channel health</Trans>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <Row key={row.workspace_id} row={row} zone={zone} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

// A write started here has no client yet, so the first thing asked is which one; only a client where the person may
// write posts is offered.
function NewPost({ org }: { org: string }) {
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
            one.organization_id === org &&
            one.archived_at === null &&
            (ROLE_PERMISSIONS as Record<string, readonly string[] | undefined>)[one.role]?.includes(
              "posts.edit",
            ),
        );
  const none = offered.length === 0;
  return (
    <>
      <Button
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
  return (
    <AllClientsFrame title={<Trans id="all_clients.title">All clients</Trans>}>
      <div className="flex flex-wrap items-center gap-3">
        <NewPost org={org} />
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
          meaning={<Trans id="all_clients.load.meaning">Nothing was changed. Try again.</Trans>}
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
