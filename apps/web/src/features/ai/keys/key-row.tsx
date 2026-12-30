import { Trans } from "@lingui/react/macro";
import type { Workspace } from "../../../shell/shell-data";
import { Button } from "../../../ui/button";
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

interface Props {
  base: string;
  row: KeyRow;
  choice: ProviderChoice;
  saved: Saved | undefined;
  revoked: boolean;
  workspaces: readonly Workspace[] | undefined;
  actions: RowActions;
  /** The server holds no such key any more. */
  onGone: () => void;
  onTested: (() => void) | undefined;
  offline: OfflineLine;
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

export function KeyTableRow(props: Props) {
  const { base, row, choice, saved, revoked, workspaces, actions, onGone } = props;
  const test = useKeyTest(base, (error) => {
    if (error.state === "not_found") onGone();
  });
  return (
    <tr data-testid="ai-key-row" data-key={row.id} className="align-top">
      <td className="py-2 pe-5">
        <div className="min-w-32 max-w-64 break-words">
          <DirText>{row.label}</DirText>
        </div>
      </td>
      <td className="py-2 pe-5">
        <div className="max-w-64 break-words">
          {choice.server_id === undefined ? choice.name : <DirText dir="ltr">{choice.name}</DirText>}
          {revoked ? null : (
            <span className="block">
              <TermsLink choice={choice} />
            </span>
          )}
        </div>
      </td>
      <td className="py-2 pe-5 whitespace-nowrap">
        {row.last4 === null ? null : <code dir="ltr">…{row.last4}</code>}
      </td>
      <td className="py-2 pe-5">
        <div className="min-w-24 max-w-48 break-words">
          {row.added_by === null ? (
            <Trans id="api_keys.row.creator_gone">A member who has left</Trans>
          ) : (
            <DirText>{row.added_by}</DirText>
          )}
        </div>
      </td>
      {workspaces && !revoked ? (
        <td className="py-2 pe-5">
          <div className="min-w-32 max-w-64 break-words">
            <Served row={row} workspaces={workspaces} />
          </div>
        </td>
      ) : null}
      {workspaces && revoked ? <td /> : null}
      <td className="py-2 pe-5">
        {revoked ? (
          <Trans id="ai.keys.revoked">Revoked</Trans>
        ) : (
          <State saved={saved} test={test} name={choice.name} />
        )}
      </td>
      <td className="py-2">
        {revoked ? null : (
          <Buttons
            row={row}
            test={test}
            actions={actions}
            offline={props.offline}
            onTested={props.onTested}
          />
        )}
      </td>
    </tr>
  );
}
