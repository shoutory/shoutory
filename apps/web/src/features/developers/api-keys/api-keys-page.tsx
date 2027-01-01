import { Trans, useLingui } from "@lingui/react/macro";
import { SCOPES, type Scope } from "@shoutory/core/authz/scopes";
import { useState } from "react";
import { useParams } from "react-router";
import { z } from "zod";
import { readZone } from "../../../account/prefs";
import { useLoad } from "../../../account/use-load";
import { request, requestPages } from "../../../http/client";
import { formatNumber } from "../../../i18n/i18n";
import { NotFoundPage } from "../../../pages/system-pages";
import { useShellData, type Workspace } from "../../../shell/shell-data";
import { Button } from "../../../ui/button";
import { ConfirmChange, Listed, useHeadingFocus } from "../../../ui/change-actions";
import { DirText } from "../../../ui/dir-text";
import { EmptyState } from "../../../ui/empty-state";
import { DATE_CELL, LocalizedDateTime, useFormatPrefs } from "../../../ui/localized";
import {
  type ApiKeyRow,
  keySchema,
  keysPath,
  prefixOf,
  revokedSchema,
  revokePath,
  SCOPE_NAMES,
  stateOf,
} from "./api-keys-data";
import { CreateKeyDialog } from "./create-key-dialog";

export const listSchema = z.array(keySchema);
const readAll = (_schema: z.ZodType<ApiKeyRow[]>, path: string) => requestPages(listSchema, path);
const isScope = (code: string): code is Scope => (SCOPES as readonly string[]).includes(code);

function When({ at, zone }: { at: string; zone: string }) {
  return <LocalizedDateTime value={new Date(at)} timeZone={zone} />;
}

function ExpiryCell({ row, zone }: { row: ApiKeyRow; zone: string }) {
  if (row.expires_at === null) {
    return (
      <span>
        <Trans id="api_keys.row.no_expiry">No expiry</Trans>
        {row.never_expires_reason === null ? null : (
          <span className="block text-sm text-text-muted">
            <DirText>{row.never_expires_reason}</DirText>
          </span>
        )}
      </span>
    );
  }
  return <When at={row.expires_at} zone={zone} />;
}

function StateBadge({ state }: { state: ReturnType<typeof stateOf> }) {
  if (state === "revoked") return <Trans id="api_keys.row.revoked">Revoked</Trans>;
  if (state === "expired") return <Trans id="api_keys.row.expired">Expired</Trans>;
  return null;
}

type KeyRowProps = { row: ApiKeyRow; zone: string; now: number; onRevoke: () => void };

function KeyRow({ row, zone, now, onRevoke }: KeyRowProps) {
  const { i18n } = useLingui();
  const prefs = useFormatPrefs();
  const state = stateOf(row, now);
  const scopes = new Intl.ListFormat(i18n.locale, { type: "unit", style: "short" }).format(
    row.scopes.map((code) => (isScope(code) ? i18n._(SCOPE_NAMES[code]) : code)),
  );
  return (
    <tr data-testid="key-row" data-state={state}>
      <td className="py-2 pe-5">
        <div className="min-w-40 max-w-80 break-words">
          <DirText>{row.name}</DirText>
          <span className="block text-sm text-text-muted">
            <StateBadge state={state} />
          </span>
        </div>
      </td>
      <td className="py-2 pe-5">
        <code dir="ltr" data-testid="key-prefix">
          {prefixOf(row)}
        </code>
      </td>
      <td className="py-2 pe-5">
        <div className="min-w-40 max-w-80 break-words">{scopes}</div>
      </td>
      <td className="py-2 pe-5" data-testid="key-workspaces">
        {formatNumber(row.workspace_count, prefs)}
      </td>
      <td className={`py-2 pe-5 ${DATE_CELL}`}>
        <ExpiryCell row={row} zone={zone} />
      </td>
      <td className={`py-2 pe-5 ${DATE_CELL}`}>
        {row.last_used_at === null ? (
          <Trans id="api_keys.row.never_used">Never used</Trans>
        ) : (
          <When at={row.last_used_at} zone={zone} />
        )}
      </td>
      <td className="py-2 pe-5">
        <div className="max-w-80 break-words">
          {row.creator_name === null ? (
            <Trans id="api_keys.row.creator_gone">A member who has left</Trans>
          ) : (
            <DirText>{row.creator_name}</DirText>
          )}
        </div>
      </td>
      <td className="py-2 whitespace-nowrap">
        {state === "active" ? (
          <Button data-testid={`key-revoke-${row.id}`} onPress={onRevoke}>
            <Trans id="api_keys.row.revoke">Revoke</Trans>
            <span className="sr-only">
              {" "}
              <DirText>{row.name}</DirText>
            </span>
          </Button>
        ) : null}
      </td>
    </tr>
  );
}

function KeysTable({ keys, onRevoke }: { keys: readonly ApiKeyRow[]; onRevoke: (row: ApiKeyRow) => void }) {
  const { t } = useLingui();
  const zone = readZone();
  const now = Date.now();
  return (
    <div className="relative overflow-x-auto" data-testid="api-keys-scroll">
      <table aria-label={t({ id: "api_keys.title", message: "API keys" })} className="w-full text-start">
        <thead>
          <tr>
            <th className="pe-5 text-start">
              <Trans id="api_keys.col.name">Name</Trans>
            </th>
            <th className="pe-5 text-start">
              <Trans id="api_keys.col.prefix">Key</Trans>
            </th>
            <th className="pe-5 text-start">
              <Trans id="api_keys.col.scopes">Can do</Trans>
            </th>
            <th className="pe-5 text-start">
              <Trans id="api_keys.col.workspaces">Workspaces</Trans>
            </th>
            <th className="pe-5 text-start">
              <Trans id="api_keys.col.expires">Expires</Trans>
            </th>
            <th className="pe-5 text-start">
              <Trans id="api_keys.col.last_used">Last used</Trans>
            </th>
            <th className="pe-5 text-start">
              <Trans id="api_keys.col.creator">Created by</Trans>
            </th>
            <th className="sr-only">
              <Trans id="members.col_actions">Actions</Trans>
            </th>
          </tr>
        </thead>
        <tbody>
          {keys.map((row) => (
            <KeyRow key={row.id} row={row} zone={zone} now={now} onRevoke={() => onRevoke(row)} />
          ))}
        </tbody>
      </table>
      <p className="mt-3 text-sm text-text-muted">
        <Trans id="api_keys.zone_note">Times are shown in {zone}.</Trans>
      </p>
    </div>
  );
}

// The first request a new key can make: three lines with a placeholder for the key, never a real one.
function FirstCall({ workspace }: { workspace: string }) {
  const origin = window.location.origin;
  return (
    <pre
      dir="ltr"
      data-testid="key-first-call"
      className="overflow-x-auto rounded-md bg-surface-2 p-3 text-sm"
    >
      {`curl \\\n  -H "Authorization: Bearer YOUR_KEY" \\\n  ${origin}/api/v1/workspaces/${workspace}/posts`}
    </pre>
  );
}

type Open = { mode: "create" } | { mode: "revoke"; row: ApiKeyRow } | null;

function Keys({ workspace, others }: { workspace: Workspace; others: readonly Workspace[] }) {
  const heading = useHeadingFocus();
  const { state, reload, refresh } = useLoad(listSchema, keysPath(workspace.id), 0, readAll);
  const [open, setOpen] = useState<Open>(null);
  const revoking = open?.mode === "revoke" ? open.row : null;
  const reaches = revoking?.workspace_count ?? 0;
  const count = formatNumber(reaches, useFormatPrefs());
  const name = revoking?.name ?? "";
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 ref={heading.ref} tabIndex={-1} className="font-heading text-2xl outline-none">
          <Trans id="api_keys.title">API keys</Trans>
        </h1>
        <Button rank="primary" data-testid="key-new" onPress={() => setOpen({ mode: "create" })}>
          <Trans id="api_keys.new">Create key</Trans>
        </Button>
      </div>
      <Listed state={state} reload={reload} shape="table" reserve="min-h-56">
        {(keys) =>
          keys.length === 0 ? (
            <EmptyState kind="first-use" title={<Trans id="api_keys.empty_title">No API keys yet</Trans>}>
              <Trans id="api_keys.empty_body">Create a key, then send your first request with it:</Trans>
            </EmptyState>
          ) : (
            <KeysTable keys={keys} onRevoke={(row) => setOpen({ mode: "revoke", row })} />
          )
        }
      </Listed>
      {state.status === "done" && state.data.length === 0 ? <FirstCall workspace={workspace.id} /> : null}
      {open?.mode === "create" ? (
        <CreateKeyDialog
          organization={workspace.organization_id}
          workspaces={others}
          current={workspace.id}
          role={workspace.role}
          onClose={() => setOpen(null)}
          onLost={refresh}
          onDone={() => {
            refresh();
            heading.move();
          }}
        />
      ) : null}
      <ConfirmChange
        danger
        title={
          <Trans id="api_keys.revoke_title">
            Revoke <DirText>{name}</DirText>?
          </Trans>
        }
        label={<Trans id="api_keys.revoke_confirm">Revoke key</Trans>}
        isOpen={revoking !== null}
        onClose={() => setOpen(null)}
        run={async () => {
          await request(revokedSchema, revokePath(revoking?.id ?? ""), { method: "DELETE" });
        }}
        onDone={() => {
          refresh();
          heading.move();
        }}
      >
        <Trans id="api_keys.revoke_impact">
          Calls with this key fail from now on. This cannot be undone; make a new key if you need one.
        </Trans>
        {reaches > 1 ? (
          <p className="mt-2">
            <Trans id="api_keys.revoke_all">
              This key reaches {count} workspaces, and it stops working in all its workspaces.
            </Trans>
          </p>
        ) : null}
      </ConfirmChange>
    </>
  );
}

function Developers({ workspace, all }: { workspace: Workspace; all: readonly Workspace[] }) {
  if (!workspace.permissions.includes("developers.manage")) {
    return (
      <>
        <h1 className="font-heading text-2xl">
          <Trans id="api_keys.title">API keys</Trans>
        </h1>
        <p>
          <Trans id="api_keys.need_permission">
            You need the permission to manage API keys to see them. Ask an owner or admin of this workspace.
          </Trans>
        </p>
      </>
    );
  }
  const reachable = all.filter(
    (candidate) =>
      candidate.organization_id === workspace.organization_id &&
      candidate.archived_at === null &&
      candidate.permissions.includes("developers.manage"),
  );
  return <Keys workspace={workspace} others={reachable} />;
}

export function ApiKeysPage() {
  const { ws } = useParams();
  const data = useShellData();
  if ("error" in data)
    return (
      <h1 className="font-heading text-2xl">
        <Trans id="api_keys.title">API keys</Trans>
      </h1>
    );
  const workspace = data.workspaces.find((candidate) => candidate.id === ws);
  if (!workspace) return <NotFoundPage />;
  return <Developers workspace={workspace} all={data.workspaces} />;
}
