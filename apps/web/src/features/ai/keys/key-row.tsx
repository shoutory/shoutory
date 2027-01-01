import { Trans, useLingui } from "@lingui/react/macro";
import { createContext, type ReactNode, useContext } from "react";
import type { Workspace } from "../../../shell/shell-data";
import { Button } from "../../../ui/button";
import type { Column } from "../../../ui/data-table";
import { DirText, nameList } from "../../../ui/dir-text";
import { ErrorPanel } from "../../../ui/error-panel";
import { testCopy, useKeyTest, useVerdictWords } from "./key-test";
import type { KeyRow, ProviderChoice } from "./keys-data";
import type { OfflineLine } from "./offline-line";
import { TermsLink } from "./terms-link";

/** What the open screen knows about a key saved on it; none of it is stored. */
export interface Saved {
  /** Counts the replacements, so an earlier verdict goes with the key it was about. */
  readonly revision: number;
  readonly tested: boolean;
  /** The `updated_at` of the row before the save, `null` for a new key. */
  readonly was: string | null;
  /** The `updated_at` the save gave the row, once the list shows it: what was saved is about that version only. */
  readonly at?: string;
}

interface RowActions {
  readonly replace: () => void;
  readonly revoke: () => void;
  /** Present on the organization's screen, where a key serves chosen workspaces. */
  readonly choose?: () => void;
}

function State({ saved, test, name }: { saved: Saved | undefined; test: Test; name: string }) {
  const words = useVerdictWords(name);
  const shown = () => {
    if (test.busy) return <Trans id="ai.keys.testing">Testing the key…</Trans>;
    // An earlier verdict would contradict the failure below it.
    if (test.failure) return null;
    if (test.verdict) return words[test.verdict];
    if (!saved) return null;
    return saved.tested ? words.ok : <Trans id="ai.keys.not_tested">Saved, not tested</Trans>;
  };
  return (
    <div role="status" aria-live="polite" className="max-w-80 break-words">
      {shown()}
      {test.failure ? <ErrorPanel error={test.failure} {...testCopy(test.failure)} /> : null}
    </div>
  );
}

type Test = ReturnType<typeof useKeyTest>;

interface ButtonsProps {
  row: KeyRow;
  test: Test;
  actions: RowActions;
  offline: OfflineLine;
  onTested: (() => void) | undefined;
}

function Buttons({ row, test, actions, offline, onTested }: ButtonsProps) {
  const { online, describes } = offline;
  const named = (
    <span className="sr-only">
      {" "}
      <DirText>{row.label}</DirText>
    </span>
  );
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button
        data-testid="ai-key-test"
        busy={test.busy}
        aria-disabled={test.busy || !online}
        {...describes}
        onPress={() => void test.run({ key_id: row.id }).then(onTested)}
      >
        <Trans id="ai.keys.test">Test key</Trans>
        {named}
      </Button>
      <Button data-testid="ai-key-replace" aria-disabled={!online} {...describes} onPress={actions.replace}>
        <Trans id="ai.keys.replace">Replace key</Trans>
        {named}
      </Button>
      {actions.choose ? (
        <Button
          data-testid="ai-key-workspaces"
          aria-disabled={!online}
          {...describes}
          onPress={actions.choose}
        >
          <Trans id="ai.keys.choose_workspaces">Choose workspaces</Trans>
          {named}
        </Button>
      ) : null}
      <Button data-testid="ai-key-revoke" aria-disabled={!online} {...describes} onPress={actions.revoke}>
        <Trans id="ai.keys.revoke">Revoke key</Trans>
        {named}
      </Button>
    </div>
  );
}

function Served({ row, workspaces }: { row: KeyRow; workspaces: readonly Workspace[] }) {
  const names = workspaces.filter((one) => row.workspace_ids.includes(one.id)).map((one) => one.name);
  if (names.length === 0) return <Trans id="ai.keys.no_workspaces">No workspace uses this key yet.</Trans>;
  return <>{nameList(names)}</>;
}

/** What testing a key needs from the screen. */
export const KeyTests = createContext<{ base: string; onGone: () => void }>({
  base: "",
  onGone: () => undefined,
});

const RowTest = createContext<Test | null>(null);

/** One test for each row, which its state and its buttons both read. */
export function KeyScope({ row, children }: { row: KeyRow; children: ReactNode }) {
  const { base, onGone } = useContext(KeyTests);
  const test = useKeyTest(base, (error) => {
    if (error.state === "not_found") onGone();
  });
  return (
    <RowTest.Provider key={row.id} value={test}>
      {children}
    </RowTest.Provider>
  );
}

function useRowTest(): Test {
  const test = useContext(RowTest);
  if (!test) throw new Error("a key's cell is outside its row");
  return test;
}

function StateCell({ saved, name }: { saved: Saved | undefined; name: string }) {
  return <State saved={saved} test={useRowTest()} name={name} />;
}

function ButtonsCell(props: Omit<ButtonsProps, "test">) {
  return <Buttons {...props} test={useRowTest()} />;
}

function Provided({ choice, revoked }: { choice: ProviderChoice; revoked: boolean }) {
  return (
    <div className="max-w-64 break-words">
      {choice.server_id === undefined ? choice.name : <DirText dir="ltr">{choice.name}</DirText>}
      {revoked ? null : (
        <span className="block">
          <TermsLink choice={choice} />
        </span>
      )}
    </div>
  );
}

function AddedBy({ row }: { row: KeyRow }) {
  return (
    <div className="min-w-24 max-w-48 break-words">
      {row.added_by === null ? (
        <Trans id="api_keys.row.creator_gone">A member who has left</Trans>
      ) : (
        <DirText>{row.added_by}</DirText>
      )}
    </div>
  );
}

export interface KeyColumns {
  /** The organization's workspaces, where a key is shared with some of them. */
  workspaces: readonly Workspace[] | undefined;
  /** How the screen knows one key: its provider, what was saved about it here, and whether it was revoked. */
  look: (row: KeyRow) => { choice: ProviderChoice; saved: Saved | undefined; revoked: boolean };
  actionsFor: (row: KeyRow) => RowActions;
  offline: OfflineLine;
  onTested: (() => void) | undefined;
}

export function useKeyColumns({ workspaces, look, actionsFor, offline, onTested }: KeyColumns) {
  const { t } = useLingui();
  const shared: Column<KeyRow>[] = workspaces
    ? [
        {
          id: "workspaces",
          header: t({ id: "api_keys.col.workspaces", message: "Workspaces" }),
          cell: (row) =>
            look(row).revoked ? null : (
              <div className="min-w-32 max-w-64 break-words">
                <Served row={row} workspaces={workspaces} />
              </div>
            ),
        },
      ]
    : [];
  const columns: Column<KeyRow>[] = [
    {
      id: "label",
      header: t({ id: "ai.keys.label", message: "Label" }),
      rowHeader: true,
      cell: (row) => (
        <div className="min-w-32 max-w-64 break-words">
          <DirText>{row.label}</DirText>
        </div>
      ),
    },
    {
      id: "provider",
      header: t({ id: "ai.keys.provider", message: "Provider" }),
      cell: (row) => <Provided {...look(row)} />,
    },
    {
      id: "key",
      header: t({ id: "ai.keys.key", message: "Key" }),
      className: "whitespace-nowrap",
      cell: (row) => (row.last4 === null ? null : <code dir="ltr">…{row.last4}</code>),
    },
    {
      id: "added_by",
      header: t({ id: "ai.keys.added_by", message: "Added by" }),
      cell: (row) => <AddedBy row={row} />,
    },
    ...shared,
    {
      id: "state",
      header: t({ id: "ai.keys.col_state", message: "State" }),
      cell: (row) => {
        const { revoked, saved, choice } = look(row);
        if (revoked) return <Trans id="ai.keys.revoked">Revoked</Trans>;
        return <StateCell saved={saved} name={choice.name} />;
      },
    },
    {
      id: "actions",
      header: t({ id: "members.col_actions", message: "Actions" }),
      cell: (row) =>
        look(row).revoked ? null : (
          <ButtonsCell row={row} actions={actionsFor(row)} offline={offline} onTested={onTested} />
        ),
    },
  ];
  return columns;
}
