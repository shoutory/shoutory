import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { type ReactNode, useEffect, useState } from "react";
import { Form } from "react-aria-components";
import { useParams } from "react-router";
import { z } from "zod";
import { useLoad } from "../../../account/use-load";
import { SubmitButton } from "../../../auth/auth-frame";
import { useStepUp } from "../../../auth/step-up";
import type { ApiError } from "../../../http/client";
import { request, requestPages } from "../../../http/client";
import { formatNumber } from "../../../i18n/i18n";
import { NotFoundPage } from "../../../pages/system-pages";
import {
  ConfirmChange,
  changeCopy,
  Listed,
  useChange,
  useHeadingFocus,
} from "../../../settings/member-actions";
import { useShellData } from "../../../shell/shell-data";
import { Button } from "../../../ui/button";
import { Dialog } from "../../../ui/dialog";
import { DirText } from "../../../ui/dir-text";
import { EmptyState } from "../../../ui/empty-state";
import { ErrorPanel } from "../../../ui/error-panel";
import { useFormatPrefs } from "../../../ui/localized";
import { Select } from "../../../ui/select";
import { TextArea } from "../../../ui/text-area";
import { TextField } from "../../../ui/text-field";
import {
  addressesOf,
  appPath,
  appSchema,
  appsPath,
  createdSchema,
  deletedSchema,
  type Kind,
  type OAuthApp,
} from "./oauth-apps-data";

const MAX_NAME = 100;
const MAX_ADDRESSES = 10;
const listSchema = z.array(appSchema);
const readAll = (_schema: z.ZodType<OAuthApp[]>, path: string) => requestPages(listSchema, path);

function createCopy(error: ApiError): { what: ReactNode; meaning: ReactNode } {
  if (error.code === "limit_reached") {
    return {
      what: <Trans id="oauth_apps.create.limit.what">We could not register the app</Trans>,
      meaning: (
        <Trans id="oauth_apps.create.limit.meaning">
          This workspace already has 20 apps, the most it can hold. Delete one first. No app was registered.
        </Trans>
      ),
    };
  }
  if (error.code === "validation_failed") {
    return {
      what: <Trans id="oauth_apps.create.invalid.what">We could not register the app</Trans>,
      meaning: (
        <Trans id="oauth_apps.create.invalid.meaning">
          A web address must start with https:// and have no # part. An address on your own computer
          (http://127.0.0.1 or http://localhost) is only for an app that runs there. No app was registered.
        </Trans>
      ),
    };
  }
  if (error.state === "not_found") {
    return {
      what: <Trans id="oauth_apps.create.refused.what">We could not register the app</Trans>,
      meaning: (
        <Trans id="oauth_apps.create.refused.meaning">
          Your role may have changed. No app was registered.
        </Trans>
      ),
    };
  }
  return changeCopy(error);
}

function AppForm({
  workspace,
  onClose,
  onMade,
  onPending,
}: {
  workspace: string;
  onClose: () => void;
  onMade: () => void;
  onPending: (pending: boolean) => void;
}) {
  const { t } = useLingui();
  const [name, setName] = useState("");
  const [addresses, setAddresses] = useState("");
  const [kind, setKind] = useState<Kind>("web");
  const [invalid, setInvalid] = useState(false);
  const list = addressesOf(addresses);
  const missing = name.trim() === "" || list.length === 0 || list.length > MAX_ADDRESSES;
  const save = useChange(async () => {
    await request(createdSchema, appsPath(workspace), {
      method: "POST",
      body: { name: name.trim(), redirect_uris: list, application_type: kind },
    });
    onMade();
  });
  const { pending } = save;
  useEffect(() => onPending(pending), [pending, onPending]);
  return (
    <Form
      validationBehavior="aria"
      className="flex flex-col gap-5"
      onSubmit={(event) => {
        event.preventDefault();
        setInvalid(missing);
        if (!missing) void save.run();
      }}
    >
      <TextField
        label={t({ id: "oauth_apps.create.name", message: "Name" })}
        testId="oauth-app-name"
        maxLength={MAX_NAME}
        value={name}
        onChange={setName}
      />
      <TextArea
        label={t({ id: "oauth_apps.create.addresses", message: "Callback addresses, one on each line" })}
        testId="oauth-app-uris"
        rows={3}
        value={addresses}
        onChange={setAddresses}
      />
      <Select
        label={t({ id: "oauth_apps.create.kind", message: "Where the app runs" })}
        testId="oauth-app-kind"
        value={kind}
        onChange={(value) => setKind(value as Kind)}
        options={[
          { value: "web", label: t({ id: "oauth_apps.kind.web", message: "On a server (a web app)" }) },
          {
            value: "native",
            label: t({ id: "oauth_apps.kind.native", message: "On a person's own computer" }),
          },
        ]}
      />
      <p className="text-sm text-text-muted">
        <Trans id="oauth_apps.create.no_secret">
          The app gets no secret. It signs in with PKCE, and people see it as not verified.
        </Trans>
      </p>
      {invalid ? (
        <p role="alert" className="text-sm text-danger" data-testid="oauth-app-invalid">
          <Trans id="oauth_apps.create.incomplete">
            Enter a name and one to ten callback addresses, one on each line.
          </Trans>
        </p>
      ) : null}
      {save.failure ? <ErrorPanel focusOnMount error={save.failure} {...createCopy(save.failure)} /> : null}
      <div className="flex flex-wrap justify-end gap-3">
        <Button aria-disabled={save.pending} onPress={onClose} data-testid="oauth-app-cancel">
          <Trans id="oauth_apps.create.cancel">Cancel</Trans>
        </Button>
        <SubmitButton testId="oauth-app-create" pending={save.pending} online={save.online}>
          <Trans id="oauth_apps.create.submit">Register app</Trans>
        </SubmitButton>
      </div>
    </Form>
  );
}

function RegisterDialog({
  workspace,
  onClose,
  onDone,
}: {
  workspace: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const [pending, setPending] = useState(false);
  return (
    <Dialog
      isOpen
      locked={pending}
      onOpenChange={(open) => !open && onClose()}
      title={<Trans id="oauth_apps.create.title">Register an app</Trans>}
    >
      <AppForm
        workspace={workspace}
        onClose={onClose}
        onMade={() => {
          onClose();
          onDone();
        }}
        onPending={setPending}
      />
    </Dialog>
  );
}

// A block of lines, never a table, so a phone shows the same lines stacked and nothing scrolls sideways.
function AppItem({ app, onDelete }: { app: OAuthApp; onDelete: () => void }) {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  const name = app.name ?? app.client_id;
  const count = app.connections;
  const shown = formatNumber(count, prefs);
  return (
    <li
      data-testid="oauth-app-row"
      className="flex flex-col gap-2 border-b border-border py-4 sm:flex-row sm:items-start sm:justify-between"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <span className="wrap-anywhere font-medium">
          <DirText>{name}</DirText>
          <span className="ms-2 text-sm text-text-muted" data-testid="oauth-app-unverified">
            <Trans id="connected_apps.unverified">Not verified</Trans>
          </span>
        </span>
        <span className="text-sm text-text-muted">
          <Trans id="oauth_apps.row.client_id">Client ID</Trans>{" "}
          <code dir="ltr" data-testid="oauth-app-client-id" className="break-all">
            {app.client_id}
          </code>
        </span>
        <ul className="text-sm text-text-muted">
          {app.redirect_uris.map((address) => (
            <li key={address}>
              <code dir="ltr" className="break-all">
                {address}
              </code>
            </li>
          ))}
        </ul>
        <span className="text-sm text-text-muted" data-testid="oauth-app-connections">
          {t({
            id: "oauth_apps.row.connections",
            message: plural(count, {
              0: "No one has connected it",
              one: "1 connection",
              other: `${shown} connections`,
            }),
          })}
        </span>
      </div>
      <Button data-testid={`oauth-app-delete-${app.client_id}`} onPress={onDelete}>
        <Trans id="oauth_apps.row.delete">Delete</Trans>
        <span className="sr-only">
          {" "}
          <DirText>{name}</DirText>
        </span>
      </Button>
    </li>
  );
}

function Apps({ workspace }: { workspace: string }) {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  const heading = useHeadingFocus();
  const stepUp = useStepUp();
  const { state, reload, refresh } = useLoad(listSchema, appsPath(workspace), 0, readAll);
  const [registering, setRegistering] = useState(false);
  const [deleting, setDeleting] = useState<OAuthApp | null>(null);
  const name = deleting?.name ?? deleting?.client_id ?? "";
  const connections = deleting?.connections ?? 0;
  const shown = formatNumber(connections, prefs);
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 ref={heading.ref} tabIndex={-1} className="font-heading text-2xl outline-none">
          <Trans id="oauth_apps.title">OAuth apps</Trans>
        </h1>
        <Button data-testid="oauth-app-new" onPress={() => setRegistering(true)}>
          <Trans id="oauth_apps.new">Register an app</Trans>
        </Button>
      </div>
      <p className="mt-2 max-w-prose text-text-muted">
        <Trans id="oauth_apps.intro">
          Register an app of your own that people sign in to with their Shoutory account. Each person says
          what it may reach.
        </Trans>
      </p>
      <Listed state={state} reload={reload} shape="cards" reserve="min-h-56">
        {(apps) =>
          apps.length === 0 ? (
            <EmptyState kind="first-use" title={<Trans id="oauth_apps.empty_title">No apps yet</Trans>}>
              <Trans id="oauth_apps.empty_body">Register your first app to get its client ID.</Trans>
            </EmptyState>
          ) : (
            <ul data-testid="oauth-apps-list">
              {apps.map((app) => (
                <AppItem key={app.client_id} app={app} onDelete={() => setDeleting(app)} />
              ))}
            </ul>
          )
        }
      </Listed>
      {registering ? (
        <RegisterDialog
          workspace={workspace}
          onClose={() => setRegistering(false)}
          onDone={() => {
            refresh();
            heading.move();
          }}
        />
      ) : null}
      <ConfirmChange
        title={
          <Trans id="oauth_apps.delete_title">
            Delete <DirText>{name}</DirText>?
          </Trans>
        }
        label={<Trans id="oauth_apps.delete_confirm">Delete app</Trans>}
        isOpen={deleting !== null}
        onClose={() => setDeleting(null)}
        run={async () => {
          await stepUp(() =>
            request(deletedSchema, appPath(deleting?.client_id ?? ""), { method: "DELETE" }),
          );
        }}
        onDone={() => {
          refresh();
          heading.move();
        }}
      >
        <Trans id="oauth_apps.delete_impact">
          People who connected this app lose access now. This cannot be undone.
        </Trans>
        {connections > 0 ? (
          <p className="mt-2">
            {t({
              id: "oauth_apps.delete_connections",
              message: plural(connections, {
                one: "1 connection ends now.",
                other: `${shown} connections end now.`,
              }),
            })}
          </p>
        ) : null}
      </ConfirmChange>
    </>
  );
}

export function OAuthAppsPage() {
  const { ws } = useParams();
  const data = useShellData();
  if ("error" in data)
    return (
      <h1 className="font-heading text-2xl">
        <Trans id="oauth_apps.title">OAuth apps</Trans>
      </h1>
    );
  const workspace = data.workspaces.find((candidate) => candidate.id === ws);
  if (!workspace) return <NotFoundPage />;
  if (!workspace.permissions.includes("developers.manage")) {
    return (
      <>
        <h1 className="font-heading text-2xl">
          <Trans id="oauth_apps.title">OAuth apps</Trans>
        </h1>
        <p>
          <Trans id="oauth_apps.need_permission">
            You need the permission to manage developer tools to see apps. Ask an owner or admin of this
            workspace.
          </Trans>
        </p>
      </>
    );
  }
  return <Apps workspace={workspace.id} />;
}
