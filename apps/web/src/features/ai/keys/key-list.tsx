import { Trans, useLingui } from "@lingui/react/macro";
import { type ReactNode, useState } from "react";
import { z } from "zod";
import { useStepUp } from "../../../auth/step-up";
import { outcomeUnknown, request } from "../../../http/client";
import type { Workspace } from "../../../shell/shell-data";
import { Button } from "../../../ui/button";
import { ConfirmChange, useHeadingFocus } from "../../../ui/change-actions";
import { UNCONFIRMED } from "../../../ui/unconfirmed";
import { KeyDialog, type KeyTarget } from "./key-dialog";
import { KeyTableRow, type Saved } from "./key-row";
import { type KeyRow, openChoices, type ProviderChoice, providerOf, type Server } from "./keys-data";
import { type OfflineLine, useOfflineLine, useOfflineWords } from "./offline-line";
import { useReadAfterFailure } from "./use-read-after-failure";
import { WorkspacesDialog } from "./workspaces-dialog";

interface Props {
  /** The address of the owner's keys: a workspace's or an organization's. */
  base: string;
  title: ReactNode;
  /** Said under the heading, above the keys. */
  notice?: ReactNode;
  empty: ReactNode;
  keys: readonly KeyRow[];
  servers: readonly Server[];
  /** The organization's workspaces, on the screen where a key is shared with some of them. */
  workspaces?: readonly Workspace[];
  refresh: () => void;
  /** A stored key was tested: nothing in the list changed, but what the test found may have. */
  onTested?: () => void;
}

type Open = { mode: "add" } | { mode: "replace" | "revoke" | "choose"; row: KeyRow } | null;

function Head({ shared }: { shared: boolean }) {
  return (
    <thead>
      <tr>
        <th className="pe-5 text-start">
          <Trans id="ai.keys.label">Label</Trans>
        </th>
        <th className="pe-5 text-start">
          <Trans id="ai.keys.provider">Provider</Trans>
        </th>
        <th className="pe-5 text-start">
          <Trans id="ai.keys.key">Key</Trans>
        </th>
        <th className="pe-5 text-start">
          <Trans id="ai.keys.added_by">Added by</Trans>
        </th>
        {shared ? (
          <th className="pe-5 text-start">
            <Trans id="api_keys.col.workspaces">Workspaces</Trans>
          </th>
        ) : null}
        <th className="pe-5 text-start">
          <Trans id="ai.keys.col_state">State</Trans>
        </th>
        <th className="sr-only">
          <Trans id="members.col_actions">Actions</Trans>
        </th>
      </tr>
    </thead>
  );
}

function RevokeKey({ base, row, onClose, onRevoked, onFailure }: RevokeProps) {
  const stepUp = useStepUp();
  const offlineReason = useOfflineWords();
  return (
    <ConfirmChange
      offlineReason={offlineReason}
      title={<Trans id="ai.keys.revoke">Revoke key</Trans>}
      label={<Trans id="ai.keys.revoke">Revoke key</Trans>}
      dismiss={<Trans id="ai.keys.keep">Keep key</Trans>}
      isOpen
      onClose={onClose}
      onFailure={onFailure}
      copyFor={(error) => (outcomeUnknown(error) ? UNCONFIRMED : undefined)}
      run={async () => {
        const at = `${base}/${row.id}`;
        await stepUp(() => request(z.unknown(), at, { method: "DELETE", envelope: false }));
      }}
      onDone={() => onRevoked(row)}
    >
      <Trans id="ai.keys.revoke_impact">
        We erase this key, and AI actions that use it stop. You cannot undo this.
      </Trans>
    </ConfirmChange>
  );
}

interface RevokeProps {
  base: string;
  row: KeyRow;
  onClose: () => void;
  onRevoked: (row: KeyRow) => void;
  onFailure: () => void;
}

interface Revoked {
  readonly row: KeyRow;
  readonly choice: ProviderChoice;
}

// What the open screen remembers about its own writes: the keys it saved and the ones it revoked.
function useScreenState(keys: readonly KeyRow[]) {
  const [saved, setSaved] = useState<Readonly<Record<string, Saved>>>({});
  const [revoked, setRevoked] = useState<readonly Revoked[]>([]);
  const gone = new Map(revoked.map((one) => [one.row.id, one.choice]));
  const live = keys.filter((row) => !gone.has(row.id));
  const rows = [...live, ...revoked.map((one) => one.row)].sort((a, b) =>
    a.created_at.localeCompare(b.created_at),
  );
  // The list that follows a save shows the version the save made.
  const arrived = live.find((row) => {
    const entry = saved[row.id];
    return entry !== undefined && entry.at === undefined && row.updated_at !== entry.was;
  });
  if (arrived) {
    setSaved((now) => {
      const entry = now[arrived.id];
      return entry ? { ...now, [arrived.id]: { ...entry, at: arrived.updated_at } } : now;
    });
  }
  const wrote = (id: string, tested: boolean) => {
    const was = keys.find((row) => row.id === id)?.updated_at ?? null;
    setSaved((now) => ({ ...now, [id]: { tested, was, revision: (now[id]?.revision ?? 0) + 1 } }));
  };
  return {
    saved,
    live,
    rows,
    /** Who a revoked key was for, as it read then: its server may be removed afterwards. */
    revokedFor: (row: KeyRow) => gone.get(row.id),
    /** What was saved here, while the row is still the version that save made. */
    savedOf: (row: KeyRow) => {
      const entry = saved[row.id];
      return entry?.at === undefined || entry.at === row.updated_at ? entry : undefined;
    },
    wrote,
    dropped: (row: KeyRow, choice: ProviderChoice) => setRevoked((now) => [...now, { row, choice }]),
  };
}

type Screen = ReturnType<typeof useScreenState>;

type TableProps = Props & { screen: Screen; setOpen: (open: Open) => void; offline: OfflineLine };

function Table(props: TableProps) {
  const { t } = useLingui();
  const { base, servers, workspaces, screen, setOpen, offline } = props;
  return (
    <div className="relative overflow-x-auto" data-testid="ai-keys-scroll">
      <table aria-label={t({ id: "ai.keys.title", message: "AI keys" })} className="w-full text-start">
        <Head shared={workspaces !== undefined} />
        <tbody>
          {screen.rows.map((row) => (
            <KeyTableRow
              // A verdict is about one version of one key: another version draws the row anew.
              key={`${row.id}:${screen.saved[row.id]?.revision ?? 0}:${row.updated_at}`}
              base={base}
              row={row}
              choice={screen.revokedFor(row) ?? providerOf(row, servers)}
              saved={screen.savedOf(row)}
              revoked={screen.revokedFor(row) !== undefined}
              offline={offline}
              workspaces={workspaces}
              onGone={props.refresh}
              onTested={props.onTested}
              actions={{
                replace: () => setOpen({ mode: "replace", row }),
                revoke: () => setOpen({ mode: "revoke", row }),
                ...(workspaces ? { choose: () => setOpen({ mode: "choose", row }) } : {}),
              }}
            />
          ))}
        </tbody>
      </table>
    </div>
  );
}

type DialogProps = Props & {
  screen: Screen;
  open: Open;
  onClose: () => void;
  moveFocus: () => void;
  onFailure: () => void;
};

function Dialogs(props: DialogProps) {
  const { base, servers, workspaces, refresh, screen, open, onClose, onFailure } = props;
  if (open === null) return null;
  if (open.mode === "revoke") {
    const revoked = (row: KeyRow) => {
      screen.dropped(row, providerOf(row, servers));
      refresh();
      props.moveFocus();
    };
    const shown = { base, row: open.row, onClose, onFailure };
    return <RevokeKey {...shown} onRevoked={revoked} />;
  }
  if (open.mode === "choose") {
    const shown = { base, row: open.row, onClose, onChanged: refresh };
    return <WorkspacesDialog {...shown} workspaces={workspaces ?? []} />;
  }
  const target: KeyTarget =
    open.mode === "add"
      ? { mode: "add", choices: openChoices(screen.live, servers) }
      : { mode: "replace", row: open.row, choice: providerOf(open.row, servers) };
  const saved = (id: string, tested: boolean) => {
    screen.wrote(id, tested);
    refresh();
    // The button that opened the dialog may be gone: its row is drawn again, or nothing is left to add.
    props.moveFocus();
  };
  return <KeyDialog base={base} target={target} onClose={onClose} onSaved={saved} onFailure={onFailure} />;
}

/** The keys of one owner, with everything that can be done to them. */
export function KeyList(props: Props) {
  const heading = useHeadingFocus();
  const screen = useScreenState(props.keys);
  const [open, setOpen] = useState<Open>(null);
  const after = useReadAfterFailure(props.refresh);
  const offline = useOfflineLine();
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 ref={heading.ref} tabIndex={-1} className="font-heading text-xl outline-none">
          {props.title}
        </h2>
        {openChoices(screen.live, props.servers).length > 0 ? (
          <Button rank="primary" data-testid="ai-key-add" onPress={() => setOpen({ mode: "add" })}>
            <Trans id="ai.keys.add">Add key</Trans>
          </Button>
        ) : null}
      </div>
      {props.notice}
      {screen.live.length > 0 ? offline.line : null}
      {screen.rows.length === 0 ? (
        <p className="text-text-muted">{props.empty}</p>
      ) : (
        <Table {...props} screen={screen} setOpen={setOpen} offline={offline} />
      )}
      <Dialogs
        {...props}
        screen={screen}
        open={open}
        onClose={() => {
          setOpen(null);
          after.closed();
        }}
        onFailure={after.failed}
        moveFocus={heading.move}
      />
    </>
  );
}
