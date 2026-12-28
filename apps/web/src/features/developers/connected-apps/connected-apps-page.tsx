import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { type ReactNode, useState } from "react";
import { z } from "zod";
import { readZone } from "../../../account/prefs";
import { useLoad } from "../../../account/use-load";
import { request, requestPages } from "../../../http/client";
import { formatNumber } from "../../../i18n/i18n";
import { useShellData } from "../../../shell/shell-data";
import { Button } from "../../../ui/button";
import { ConfirmChange, Listed, useHeadingFocus } from "../../../ui/change-actions";
import { DirText } from "../../../ui/dir-text";
import { EmptyState } from "../../../ui/empty-state";
import { DATE_CELL, LocalizedDateTime, useFormatPrefs } from "../../../ui/localized";
import { scopeWords } from "../consent/consent-data";
import { ConnectPanel } from "./connect-panel";
import {
  type AppGrant,
  type AppGroup,
  groupSchema,
  MEMBERS,
  MINE,
  mergedByApp,
  revokeAppPath,
  revokedSchema,
  revokeGrantPath,
} from "./connected-apps-data";
import { type Editing, EditPermissions } from "./edit-permissions";

export const listSchema = z.array(groupSchema);
const readApps = async (_schema: z.ZodType<AppGroup[]>, path: string) =>
  mergedByApp(await requestPages(listSchema, path));

type Open =
  { mode: "grant"; app: AppGroup; grant: AppGrant; own: boolean } | { mode: "app"; app: AppGroup } | null;

const appName = (app: AppGroup) => app.name ?? app.client_id;

function When({ at, zone }: { at: string; zone: string }) {
  return <LocalizedDateTime value={new Date(at)} timeZone={zone} />;
}

function ScopesCell({ scopes }: { scopes: readonly string[] }) {
  const { i18n } = useLingui();
  const words = scopes.map((code) => {
    const found = scopeWords(code);
    return typeof found === "string" ? found : i18n._(found);
  });
  return <>{new Intl.ListFormat(i18n.locale, { type: "unit", style: "short" }).format(words)}</>;
}

function Publisher({ app }: { app: AppGroup }) {
  return (
    <span className="text-sm text-text-muted">
      {app.publisher_host === null ? null : <DirText dir="ltr">{app.publisher_host}</DirText>}
      {app.verified ? null : (
        <span className="ms-2 font-medium text-text" data-testid="app-unverified">
          <Trans id="connected_apps.unverified">Not verified</Trans>
        </span>
      )}
    </span>
  );
}

// Below the small breakpoint a grant is a block of label and value pairs; the column headings are then read from the labels.
function Cell({ label, date, children }: { label: ReactNode; date?: true; children: ReactNode }) {
  return (
    <td className={`py-2 pe-5 max-sm:block max-sm:py-1 max-sm:pe-0 ${date ? DATE_CELL : ""}`}>
      <span className="block text-sm text-text-muted sm:hidden">{label}</span>
      <div className="max-w-80 break-words">{children}</div>
    </td>
  );
}

function GrantRow({
  app,
  grant,
  zone,
  withMember,
  onRevoke,
  onEdit,
}: {
  app: AppGroup;
  grant: AppGrant;
  zone: string;
  withMember: boolean;
  onRevoke: () => void;
  onEdit: () => void;
}) {
  return (
    <tr data-testid="grant-row" className="max-sm:block max-sm:border-b max-sm:border-border max-sm:py-3">
      {withMember ? (
        <Cell label={<Trans id="connected_apps.col.member">Member</Trans>}>
          {grant.user_name === null ? (
            <Trans id="connected_apps.member_gone">A member who has left</Trans>
          ) : (
            <DirText>{grant.user_name}</DirText>
          )}
        </Cell>
      ) : null}
      <Cell label={<Trans id="connected_apps.col.workspace">Workspace</Trans>}>
        <DirText>{grant.workspace_name}</DirText>
      </Cell>
      <Cell label={<Trans id="connected_apps.col.scopes">Can do</Trans>}>
        <ScopesCell scopes={grant.scopes} />
        {grant.delete_not_live ? (
          <span data-testid="grant-delete-not-live" className="block text-sm font-medium">
            <Trans id="connected_apps.delete_not_live">
              Deleting is not in effect: this person is no longer an Owner or Admin here.
            </Trans>
          </span>
        ) : null}
      </Cell>
      <Cell label={<Trans id="connected_apps.col.granted">Connected</Trans>} date>
        <When at={grant.granted_at} zone={zone} />
      </Cell>
      <Cell label={<Trans id="connected_apps.col.last_used">Last used</Trans>} date>
        {grant.last_used_at === null ? (
          <Trans id="connected_apps.never_used">Never used</Trans>
        ) : (
          <When at={grant.last_used_at} zone={zone} />
        )}
      </Cell>
      <td className="py-2 max-sm:block">
        <Button className="me-2" data-testid={`grant-edit-${grant.id}`} onPress={onEdit}>
          <Trans id="connected_apps.edit">Edit permissions</Trans>
          <span className="sr-only">
            {" "}
            <DirText>{appName(app)}</DirText> / <DirText>{grant.workspace_name}</DirText>
          </span>
        </Button>
        <Button data-testid={`grant-revoke-${grant.id}`} onPress={onRevoke}>
          <Trans id="connected_apps.revoke">Revoke</Trans>
          <span className="sr-only">
            {" "}
            <DirText>{appName(app)}</DirText> / <DirText>{grant.workspace_name}</DirText>
          </span>
        </Button>
      </td>
    </tr>
  );
}

function AppCard({
  app,
  withMember,
  onRevokeGrant,
  onRevokeApp,
  onEditGrant,
}: {
  app: AppGroup;
  withMember: boolean;
  onRevokeGrant: (grant: AppGrant) => void;
  onRevokeApp?: () => void;
  onEditGrant: (editing: Editing) => void;
}) {
  const { t } = useLingui();
  const zone = readZone();
  return (
    <section className="flex flex-col gap-3" data-testid="app-group" data-client={app.client_id}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-col">
          <h3 className="font-heading text-xl">
            <DirText>{appName(app)}</DirText>
          </h3>
          <Publisher app={app} />
        </div>
        {onRevokeApp ? (
          <Button data-testid={`app-revoke-${app.client_id}`} onPress={onRevokeApp}>
            <Trans id="connected_apps.revoke_app">Revoke the whole app</Trans>
            <span className="sr-only">
              {" "}
              <DirText>{appName(app)}</DirText>
            </span>
          </Button>
        ) : null}
      </div>
      <section
        className="relative overflow-x-auto"
        data-testid="connected-apps-scroll"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region has to take the keyboard to be scrolled
        tabIndex={0}
        aria-label={t({ id: "connected_apps.region", message: `Access of ${appName(app)}` })}
      >
        <table
          aria-label={t({ id: "connected_apps.table", message: "Access of an app" })}
          className="w-full text-start max-sm:block"
        >
          <thead className="max-sm:sr-only">
            <tr>
              {withMember ? (
                <th className="pe-5 text-start">
                  <Trans id="connected_apps.col.member">Member</Trans>
                </th>
              ) : null}
              <th className="pe-5 text-start">
                <Trans id="connected_apps.col.workspace">Workspace</Trans>
              </th>
              <th className="pe-5 text-start">
                <Trans id="connected_apps.col.scopes">Can do</Trans>
              </th>
              <th className="pe-5 text-start">
                <Trans id="connected_apps.col.granted">Connected</Trans>
              </th>
              <th className="pe-5 text-start">
                <Trans id="connected_apps.col.last_used">Last used</Trans>
              </th>
              <th className="sr-only">
                <Trans id="members.col_actions">Actions</Trans>
              </th>
            </tr>
          </thead>
          <tbody className="max-sm:block">
            {app.grants.map((grant) => (
              <GrantRow
                key={grant.id}
                app={app}
                grant={grant}
                zone={zone}
                withMember={withMember}
                onRevoke={() => onRevokeGrant(grant)}
                onEdit={() => onEditGrant({ app: appName(app), grant, own: !withMember })}
              />
            ))}
          </tbody>
        </table>
      </section>
    </section>
  );
}

function Impact({ open }: { open: Open }) {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  if (open === null) return null;
  const name = appName(open.app);
  if (open.mode === "app") {
    const count = open.app.grants.length;
    const shown = formatNumber(count, prefs);
    const workspaces = t({
      id: "connected_apps.workspaces_count",
      message: plural(count, { one: "1 workspace", other: `${shown} workspaces` }),
    });
    return (
      <Trans id="connected_apps.revoke_app_impact">
        <DirText>{name}</DirText> loses access to {workspaces} and stops working at once. It needs your
        approval again before it can connect.
      </Trans>
    );
  }
  const workspace = open.grant.workspace_name;
  if (open.own) {
    return (
      <Trans id="connected_apps.revoke_grant_impact">
        <DirText>{name}</DirText> can no longer use <DirText>{workspace}</DirText>. If this was its last
        workspace, it stops working at once and needs your approval again.
      </Trans>
    );
  }
  const member = open.grant.user_name ?? <Trans id="connected_apps.member_gone">A member who has left</Trans>;
  return (
    <Trans id="connected_apps.revoke_member_impact">
      This removes the connection of <DirText>{member}</DirText> to <DirText>{name}</DirText> in{" "}
      <DirText>{workspace}</DirText>. They can connect again later.
    </Trans>
  );
}

function RevokeDialog({ open, onClose, onDone }: { open: Open; onClose: () => void; onDone: () => void }) {
  const path =
    open === null
      ? ""
      : open.mode === "app"
        ? revokeAppPath(open.app.client_id)
        : revokeGrantPath(open.grant.id);
  const name = open === null ? "" : appName(open.app);
  return (
    <ConfirmChange
      title={
        <Trans id="connected_apps.revoke_title">
          Revoke <DirText>{name}</DirText>?
        </Trans>
      }
      label={<Trans id="connected_apps.revoke_confirm">Revoke access</Trans>}
      isOpen={open !== null}
      onClose={onClose}
      run={async () => {
        await request(revokedSchema, path, { method: "DELETE" });
      }}
      onDone={onDone}
    >
      <Impact open={open} />
    </ConfirmChange>
  );
}

interface SectionProps {
  onOpen: (open: Open) => void;
  onEdit: (editing: Editing) => void;
  stamp: number;
}

function Mine({ onOpen, onEdit, stamp }: SectionProps) {
  const { state, reload } = useLoad(listSchema, MINE, stamp, readApps);
  return (
    <section className="flex flex-col gap-4" aria-labelledby="connected-mine">
      <h2 id="connected-mine" className="font-heading text-xl">
        <Trans id="connected_apps.mine_title">Apps you connected</Trans>
      </h2>
      <Listed state={state} reload={reload} shape="cards" reserve="min-h-56">
        {(apps) =>
          apps.length === 0 ? (
            <EmptyState
              kind="first-use"
              title={<Trans id="connected_apps.empty_title">No apps are connected</Trans>}
            >
              <Trans id="connected_apps.empty_body">
                When an AI app or tool asks to use Shoutory for you and you allow it, it appears here.
              </Trans>
            </EmptyState>
          ) : (
            <div className="flex flex-col gap-8">
              {apps.map((app) => (
                <AppCard
                  key={app.client_id}
                  app={app}
                  withMember={false}
                  onEditGrant={onEdit}
                  onRevokeGrant={(grant) => onOpen({ mode: "grant", app, grant, own: true })}
                  {...(app.grants.length > 1 ? { onRevokeApp: () => onOpen({ mode: "app", app }) } : {})}
                />
              ))}
            </div>
          )
        }
      </Listed>
    </section>
  );
}

function Members({ onOpen, onEdit, stamp }: SectionProps) {
  const { state, reload } = useLoad(listSchema, MEMBERS, stamp, readApps);
  return (
    <section className="flex flex-col gap-4" aria-labelledby="connected-members">
      <h2 id="connected-members" className="font-heading text-xl">
        <Trans id="connected_apps.members_title">Apps your members connected</Trans>
      </h2>
      <p className="text-text-muted">
        <Trans id="connected_apps.members_body">
          You see these because you manage developer access in a workspace. You can remove permissions or
          revoke a grant.
        </Trans>
      </p>
      <Listed state={state} reload={reload} shape="cards" reserve="min-h-24">
        {(apps) =>
          apps.length === 0 ? (
            <p data-testid="members-empty">
              <Trans id="connected_apps.members_empty">No member has connected an app.</Trans>
            </p>
          ) : (
            <div className="flex flex-col gap-8">
              {apps.map((app) => (
                <AppCard
                  key={app.client_id}
                  app={app}
                  withMember
                  onEditGrant={onEdit}
                  onRevokeGrant={(grant) => onOpen({ mode: "grant", app, grant, own: false })}
                />
              ))}
            </div>
          )
        }
      </Listed>
    </section>
  );
}

export function ConnectedAppsPage() {
  const heading = useHeadingFocus();
  const data = useShellData();
  const [open, setOpen] = useState<Open>(null);
  const [stamp, setStamp] = useState(0);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [saved, setSaved] = useState(false);
  const edit = (next: Editing) => {
    setSaved(false);
    setEditing(next);
  };
  const reread = () => {
    setStamp((now) => now + 1);
    heading.move();
  };
  const manages =
    "error" in data ? false : data.workspaces.some((w) => w.permissions.includes("developers.manage"));
  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-col gap-2">
        <h1 ref={heading.ref} tabIndex={-1} className="font-heading text-2xl outline-none">
          <Trans id="connected_apps.title">Connected apps</Trans>
        </h1>
        <p className="text-text-muted">
          <Trans id="connected_apps.intro">
            These apps can act for you in the workspaces shown. They never do more than your role allows.
          </Trans>
        </p>
      </div>
      <p role="status" className="min-h-6">
        {saved ? (
          <span data-testid="grant-saved">
            <Trans id="connected_apps.edit.saved">Saved. The change holds now.</Trans>
          </span>
        ) : null}
      </p>
      <ConnectPanel read={() => readApps(listSchema, MINE)} />
      <Mine onOpen={setOpen} onEdit={edit} stamp={stamp} />
      {manages ? <Members onOpen={setOpen} onEdit={edit} stamp={stamp} /> : null}
      <RevokeDialog
        open={open}
        onClose={() => setOpen(null)}
        onDone={() => {
          setSaved(false);
          reread();
        }}
      />
      {editing === null ? null : (
        <EditPermissions
          editing={editing}
          onClose={() => setEditing(null)}
          onUnknown={() => setStamp((now) => now + 1)}
          onSaved={() => {
            setSaved(true);
            reread();
          }}
        />
      )}
    </div>
  );
}
