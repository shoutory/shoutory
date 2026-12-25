import { Trans, useLingui } from "@lingui/react/macro";
import { useMemo, useState } from "react";
import { Link, useParams } from "react-router";
import { readZone } from "../../account/prefs";
import { useLoad } from "../../account/use-load";
import { formatDate } from "../../i18n/i18n";
import { NotFoundPage } from "../../pages/system-pages";
import { isUnknownOrganization, useShellData } from "../../shell/shell-data";
import { Button } from "../../ui/button";
import { DirText } from "../../ui/dir-text";
import { EmptyState } from "../../ui/empty-state";
import { ErrorPanel } from "../../ui/error-panel";
import { LoadingStatus } from "../../ui/loading-status";
import { LocalizedDateTime, useFormatPrefs } from "../../ui/localized";
import { Select } from "../../ui/select";
import { cityOf } from "../../zones/zone-picker";
import { UnscheduledMark } from "../posts/post-words";
import { type CalendarItem, calendarAnswer, weekRange } from "./all-clients-data";
import { AllClientsFrame, ClientDot } from "./all-clients-view";

// What is planned in the week for every client the person reaches. Read only: a card opens its client's own calendar,
// where its actions are decided by the person's role in that client.
const ALL = "";

function Card({ item }: { item: CalendarItem }) {
  const { t } = useLingui();
  return (
    <li
      data-testid="all-calendar-card"
      data-workspace={item.workspace_id}
      className="flex flex-col gap-1 border-b border-border py-3"
    >
      <span className="flex items-center gap-3 text-sm text-text-muted">
        <ClientDot colour={item.workspace_colour} />
        <DirText>{item.workspace_name}</DirText>
        {" · "}
        <LocalizedDateTime value={new Date(item.due_at)} timeZone={item.due_tz} />
      </span>
      <Link to={`/w/${item.workspace_id}/posts/${item.post_id}`} className="text-link underline">
        <DirText>
          {item.excerpt === null || item.excerpt === ""
            ? t({ id: "approval.inbox.no_text", message: "(no text)" })
            : item.excerpt}
        </DirText>
      </Link>
      <UnscheduledMark shown={item.unscheduled_change} />
    </li>
  );
}

function Week({ org, range }: { org: string; range: { from: string; to: string } }) {
  const [client, setClient] = useState(ALL);
  const query = new URLSearchParams(range);
  if (client !== ALL) query.set("clients", client);
  const load = useLoad(calendarAnswer, `/api/v1/organizations/${org}/all-clients/calendar?${query}`);
  const { t } = useLingui();
  const shell = useShellData();
  const clients = "error" in shell ? [] : shell.workspaces.filter((one) => one.organization_id === org);
  return (
    <>
      <Select
        label={t({ id: "all_clients.calendar.client", message: "Client" })}
        testId="all-calendar-client"
        value={client}
        onChange={setClient}
        options={[
          { value: ALL, label: t({ id: "all_clients.calendar.all", message: "All clients" }) },
          ...clients.map((one) => ({ value: one.id, label: one.name })),
        ]}
      />
      <Items load={load} />
    </>
  );
}

function Items({ load }: { load: ReturnType<typeof useLoad<typeof calendarAnswer._output>> }) {
  const { state } = load;
  return (
    <div aria-busy={load.pending} data-testid="all-calendar" data-state={state.status}>
      {state.status === "loading" ? (
        <LoadingStatus
          shape="month"
          label={<Trans id="all_clients.calendar.loading">Loading the planned posts</Trans>}
          retry={load.reload}
          reserve="min-h-24"
        />
      ) : null}
      {state.status === "failed" ? (
        state.error.state === "not_found" ? (
          <NotFoundPage />
        ) : (
          <ErrorPanel
            focusOnMount
            error={state.error}
            what={<Trans id="all_clients.calendar.load.what">We could not load the planned posts</Trans>}
            meaning={<Trans id="all_clients.load.meaning">Nothing was changed. Try again.</Trans>}
            onRetry={load.reload}
          />
        )
      ) : null}
      {state.status === "done" && state.data.items.length === 0 ? (
        <EmptyState
          kind="cleared"
          title={<Trans id="all_clients.calendar.empty.title">Nothing is planned this week</Trans>}
        >
          <Trans id="all_clients.calendar.empty.body">
            Posts scheduled in your clients for this week show here.
          </Trans>
        </EmptyState>
      ) : null}
      {state.status === "done" && state.data.items.length > 0 ? (
        <>
          <ul>
            {state.data.items.map((item) => (
              <Card key={item.variant_id} item={item} />
            ))}
          </ul>
          {state.data.truncated ? (
            <p role="status" data-testid="all-calendar-truncated" className="text-sm">
              <Trans id="all_clients.calendar.truncated">
                This week holds more posts than are shown. Pick one client to see all of its posts.
              </Trans>
            </p>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

function Calendar({ org }: { org: string }) {
  const [offset, setOffset] = useState(0);
  const prefs = useFormatPrefs();
  const zone = readZone();
  const range = useMemo(() => weekRange(offset, zone, new Date()), [offset, zone]);
  const date = formatDate(new Date(range.from), prefs, zone, { dateStyle: "long" });
  const city = cityOf(zone, prefs.locale);
  return (
    <AllClientsFrame title={<Trans id="all_clients.calendar.title">Calendar of all clients</Trans>}>
      <div className="flex flex-wrap items-center gap-3">
        <Button data-testid="all-calendar-prev" onPress={() => setOffset((now) => now - 1)}>
          <Trans id="all_clients.calendar.prev">Earlier week</Trans>
        </Button>
        <Button data-testid="all-calendar-today" onPress={() => setOffset(0)}>
          <Trans id="all_clients.calendar.today">This week</Trans>
        </Button>
        <Button data-testid="all-calendar-next" onPress={() => setOffset((now) => now + 1)}>
          <Trans id="all_clients.calendar.next">Later week</Trans>
        </Button>
        <span data-testid="all-calendar-week" aria-live="polite" className="text-sm text-text-muted">
          <Trans id="all_clients.calendar.days_from">
            7 days from {date} (<DirText>{city}</DirText>)
          </Trans>
        </span>
      </div>
      <Week key={org} org={org} range={range} />
    </AllClientsFrame>
  );
}

export function AllCalendarPage() {
  const { org = "" } = useParams();
  const shell = useShellData();
  if (isUnknownOrganization(shell, org)) return <NotFoundPage />;
  return <Calendar org={org} />;
}
