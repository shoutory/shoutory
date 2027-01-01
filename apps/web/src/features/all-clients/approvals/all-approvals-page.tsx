import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { BULK_APPROVE_MAX } from "@shoutory/core/approval/view-model";
import { useState } from "react";
import { Checkbox } from "react-aria-components";
import { Link, useParams } from "react-router";
import { readZone } from "../../../account/prefs";
import { formatNumber } from "../../../i18n/i18n";
import { NotFoundPage } from "../../../pages/system-pages";
import { useNeedsServer } from "../../../shell/offline-banner";
import { isUnknownOrganization, useShellData } from "../../../shell/shell-data";
import { Box } from "../../../ui/box";
import { Button } from "../../../ui/button";
import { DirText, nameList } from "../../../ui/dir-text";
import { EmptyState } from "../../../ui/empty-state";
import { LocalizedDateTime, useFormatPrefs } from "../../../ui/localized";
import { AiMark } from "../../approval/ai-mark";
import { useKindWord } from "../../approval/approval-words";
import { BulkDialog } from "../../approval/inbox/bulk-dialog";
import { type ApprovalRow, approvalRow, pageOf, usePagedList } from "../all-clients-data";
import { AllClientsFrame, ClientDot, ListBody } from "../all-clients-view";

// The open requests of every client the person reaches, oldest first and gathered by client. A request is decided in its
// own client, so a row opens there and a bulk approval takes rows of one client only.
const page = pageOf(approvalRow);
const BOX_LABEL =
  "group flex min-h-6 min-w-6 pointer-coarse:min-h-11 pointer-coarse:min-w-11 items-center justify-center outline-none";

type Why = "not_yours" | "not_publish" | "stale";
const whyNot = (row: ApprovalRow): Why | null => {
  if (!row.may_decide) return "not_yours";
  if (row.kind !== "publish") return "not_publish";
  return row.stale ? "stale" : null;
};

function useWhyWords(): Record<Why, string> {
  const { t } = useLingui();
  return {
    not_yours: t({
      id: "all_clients.approvals.why.not_yours",
      message: "You cannot decide this request. Open it to read it.",
    }),
    not_publish: t({
      id: "approval.inbox.why.not_publish",
      message: "Only a request to publish can be approved here. Open it to decide.",
    }),
    stale: t({
      id: "approval.inbox.why.stale",
      message: "This post changed after it was submitted. Open it to review.",
    }),
  };
}

interface Selected {
  readonly ws: string;
  readonly ids: ReadonlySet<string>;
}

function Request({
  row,
  checked,
  onToggle,
}: {
  row: ApprovalRow;
  checked: boolean;
  onToggle: (on: boolean) => void;
}) {
  const { t } = useLingui();
  const kindWord = useKindWord();
  const words = useWhyWords();
  const why = whyNot(row);
  return (
    <li
      data-testid="all-approvals-row"
      data-request={row.request_id}
      className="flex items-start gap-3 border-b border-border py-3"
    >
      {why === null ? (
        <Checkbox
          className={BOX_LABEL}
          isSelected={checked}
          onChange={onToggle}
          aria-label={t({ id: "approval.inbox.select_one", message: "Select this request" })}
        >
          <Box />
        </Checkbox>
      ) : (
        <span className="size-6 shrink-0 pointer-coarse:size-11" />
      )}
      <div className="flex min-w-0 flex-col [&>a]:font-semibold">
        <Link to={`/w/${row.workspace_id}/approvals/${row.request_id}`} className="link-alone">
          <DirText>
            {row.preview === "" ? t({ id: "approval.inbox.no_text", message: "(no text)" }) : row.preview}
          </DirText>
        </Link>
        <span className="text-sm text-text-muted">
          {nameList(row.channels)}
          {" · "}
          {kindWord(row.kind)}
          {" · "}
          <LocalizedDateTime value={new Date(row.created_at)} timeZone={readZone()} />
        </span>
        {row.ai_assisted ? <AiMark level="some" /> : null}
        {why === null ? null : (
          <span data-testid="all-approvals-why" data-why={why} className="text-sm text-text-muted">
            {words[why]}
          </span>
        )}
      </div>
    </li>
  );
}

function groupsOf(rows: readonly ApprovalRow[]): ApprovalRow[][] {
  const groups = new Map<string, ApprovalRow[]>();
  for (const row of rows) groups.set(row.workspace_id, [...(groups.get(row.workspace_id) ?? []), row]);
  return [...groups.values()];
}

function Group({
  rows,
  selected,
  onToggle,
}: {
  rows: ApprovalRow[];
  selected: Selected | null;
  onToggle: (row: ApprovalRow, on: boolean) => void;
}) {
  const first = rows[0];
  if (!first) return null;
  const none = rows.every((row) => !row.may_decide);
  return (
    <section
      data-testid="all-approvals-group"
      data-workspace={first.workspace_id}
      className="flex flex-col gap-1"
    >
      <h2 className="flex items-center gap-3 font-heading text-xl">
        <ClientDot colour={first.workspace_colour} />
        <DirText>{first.workspace_name}</DirText>
      </h2>
      {none ? (
        <p className="text-sm text-text-muted">
          <Trans id="all_clients.approvals.viewer">
            You cannot decide any request in <DirText>{first.workspace_name}</DirText>.
          </Trans>
        </p>
      ) : null}
      <ul>
        {rows.map((row) => (
          <Request
            key={row.request_id}
            row={row}
            checked={selected?.ws === row.workspace_id && selected.ids.has(row.request_id)}
            onToggle={(on) => onToggle(row, on)}
          />
        ))}
      </ul>
    </section>
  );
}

function BulkButton({
  selected,
  count,
  onPress,
}: {
  selected: Selected | null;
  count: number;
  onPress: () => void;
}) {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  const needs = useNeedsServer();
  const reason =
    count > BULK_APPROVE_MAX
      ? t({
          id: "approval.inbox.bulk_cap",
          message: `You can approve up to ${formatNumber(BULK_APPROVE_MAX, prefs)} at once.`,
        })
      : count === 0
        ? t({ id: "approval.inbox.bulk_none", message: "Select the requests to approve." })
        : "reason" in needs
          ? needs.reason
          : undefined;
  return (
    <Button
      rank="primary"
      data-testid="all-approvals-bulk"
      data-workspace={selected?.ws}
      onPress={onPress}
      {...(reason === undefined ? {} : { "aria-disabled": true as const, reason })}
    >
      {t({
        id: "approval.inbox.bulk",
        message: plural(count, {
          0: "Approve selected",
          one: "Approve 1 selected",
          other: `Approve ${formatNumber(count, prefs)} selected`,
        }),
      })}
    </Button>
  );
}

function Queue({ rows, onChanged }: { rows: ApprovalRow[]; onChanged: () => void }) {
  const { t } = useLingui();
  const [selected, setSelected] = useState<Selected | null>(null);
  const [said, say] = useState("");
  const [asking, setAsking] = useState(false);
  const toggle = (row: ApprovalRow, on: boolean) => {
    const same = selected === null || selected.ws === row.workspace_id;
    if (on && !same) {
      say(
        t({
          id: "all_clients.approvals.one_client",
          message: `Bulk actions work on one client at a time. Selected: ${rows.find((one) => one.workspace_id === selected?.ws)?.workspace_name ?? ""}`,
        }),
      );
      return;
    }
    say("");
    const ids = new Set(same ? selected?.ids : []);
    if (on) ids.add(row.request_id);
    else ids.delete(row.request_id);
    setSelected(ids.size === 0 ? null : { ws: row.workspace_id, ids });
  };
  const chosen = rows.filter((row) => selected?.ws === row.workspace_id && selected.ids.has(row.request_id));
  return (
    <div className="flex flex-col gap-4" data-testid="all-approvals">
      <div className="flex flex-wrap items-center gap-3">
        <BulkButton selected={selected} count={chosen.length} onPress={() => setAsking(true)} />
        <span role="status" data-testid="all-approvals-note" className="text-sm">
          {said}
        </span>
      </div>
      <section
        className="relative flex flex-col gap-6 overflow-x-auto"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the labelled region must be reachable to scroll it
        tabIndex={0}
        aria-label={t({ id: "all_clients.approvals.title", message: "Approvals of all clients" })}
        data-testid="all-clients-approvals-scroll"
      >
        {groupsOf(rows).map((group) => (
          <Group key={group[0]?.workspace_id} rows={group} selected={selected} onToggle={toggle} />
        ))}
      </section>
      {asking && selected ? (
        <BulkDialog
          ws={selected.ws}
          items={chosen}
          onClose={(changed) => {
            setAsking(false);
            if (changed) {
              setSelected(null);
              onChanged();
            }
          }}
        />
      ) : null}
    </div>
  );
}

function Approvals({ org }: { org: string }) {
  const list = usePagedList(page, `/api/v1/organizations/${org}/all-clients/approvals`);
  return (
    <AllClientsFrame title={<Trans id="all_clients.approvals.title">Approvals of all clients</Trans>}>
      <ListBody
        state={list.state}
        what={<Trans id="approval.inbox.load.what">We could not load the waiting requests</Trans>}
        loading={<Trans id="approval.inbox.loading">Loading the waiting requests</Trans>}
        retry={list.retry}
        showMore={list.showMore}
        empty={
          <EmptyState
            kind="cleared"
            title={<Trans id="approval.inbox.empty.title">Nothing is waiting for you</Trans>}
          >
            <Trans id="all_clients.approvals.empty.body">
              When a post in one of your clients needs approval it appears here.
            </Trans>
          </EmptyState>
        }
      >
        {(rows) => <Queue rows={rows} onChanged={list.refresh} />}
      </ListBody>
    </AllClientsFrame>
  );
}

export function AllApprovalsPage() {
  const { org = "" } = useParams();
  const shell = useShellData();
  if (isUnknownOrganization(shell, org)) return <NotFoundPage />;
  return <Approvals key={org} org={org} />;
}
