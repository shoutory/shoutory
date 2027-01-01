import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useState } from "react";
import { useRouteLoaderData } from "react-router";
import { z } from "zod";
import { AdminCommand } from "../auth/admin-command";
import { useStepUp } from "../auth/step-up";
import { type ApiError, keyedPost, requestPages } from "../http/client";
import { SESSION_ROUTE_ID, type Session } from "../session/session";
import { TypedConfirm } from "../settings/typed-confirm";
import { SHELL_ROUTE_ID, type ShellData } from "../shell/shell-data";
import { Button } from "../ui/button";
import { changeCopy, Listed, useChange } from "../ui/change-actions";
import { DirText, isolate } from "../ui/dir-text";
import { ErrorPanel } from "../ui/error-panel";
import { LocalizedDateTime } from "../ui/localized";
import { useLoad } from "./use-load";

const PATH = "/api/v1/me/exports";
const newest = z
  .object({
    id: z.string(),
    state: z.enum(["queued", "generating", "ready", "failed", "expired"]),
    reason: z.string().nullable(),
    created_at: z.string(),
    expires_at: z.string(),
    files: z.array(z.string()),
  })
  .nullable();
type Export = NonNullable<z.infer<typeof newest>>;
const asked = z.object({ id: z.string() });

const POLL_MS = 5000;
const FILE_LINK = "inline-flex min-h-6 min-w-6 pointer-coarse:min-h-11 items-center text-link underline";

function Files({ id, names }: { id: string; names: readonly string[] }) {
  return (
    <ul className="flex flex-col gap-1">
      {names.map((name) => (
        <li key={name}>
          <a className={FILE_LINK} href={`${PATH}/${id}/files/${name}`} download>
            {name}
          </a>
        </li>
      ))}
    </ul>
  );
}

function Outcome({ row }: { row: Export }) {
  if (row.state === "ready")
    return (
      <>
        <p>
          <Trans id="account.data.ready">
            Ready. The files can be downloaded until <LocalizedDateTime value={new Date(row.expires_at)} />.
          </Trans>
        </p>
        <Files id={row.id} names={row.files} />
      </>
    );
  if (row.state === "expired")
    return (
      <p>
        <Trans id="data_export.expired">
          This export expired and its files were removed. Request a new one.
        </Trans>
      </p>
    );
  if (row.state === "failed")
    return row.reason === "too_large" ? (
      <p>
        <Trans id="data_export.too_large">This export was too large to build. Nothing was kept.</Trans>
      </p>
    ) : (
      <p>
        <Trans id="data_export.failed">This export could not be built. Request it again.</Trans>
      </p>
    );
  return (
    <p>
      <Trans id="data_export.generating">Being prepared. This page updates by itself.</Trans>
    </p>
  );
}

function Newest({ row, poll }: { row: Export | null; poll: () => void }) {
  const waiting = row?.state === "queued" || row?.state === "generating";
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(poll, POLL_MS);
    return () => clearInterval(timer);
  }, [waiting, poll]);
  if (row === null)
    return (
      <p className="text-text-muted">
        <Trans id="account.data.none">You have not asked for an export yet.</Trans>
      </p>
    );
  return (
    <div className="flex flex-col gap-2" data-testid={`my-export-${row.state}`}>
      <h3 className="text-md font-medium">
        <Trans id="data_export.asked_at">
          Asked <LocalizedDateTime value={new Date(row.created_at)} />
        </Trans>
      </h3>
      <Outcome row={row} />
    </div>
  );
}

function exportCopy(error: ApiError) {
  if (error.code !== "limit_reached") return changeCopy(error);
  return {
    what: <Trans id="account.data.limit.what">You already have 20 exports</Trans>,
    meaning: (
      <Trans id="account.data.limit.meaning">
        An export is removed after 7 days, and then you can ask again.
      </Trans>
    ),
  };
}

function ExportSection() {
  const load = useLoad(newest, PATH);
  const stepUp = useStepUp();
  const [post] = useState(keyedPost);
  const asking = useChange(async () => {
    await stepUp(() => post(asked, PATH, undefined));
    load.refresh();
  });
  return (
    <section className="flex flex-col items-start gap-3" aria-labelledby="my-export-title">
      <h2 id="my-export-title" className="font-heading text-xl">
        <Trans id="account.data.export.title">Export your data</Trans>
      </h2>
      <p>
        <Trans id="account.data.export.intro">
          A copy of what is kept about you: your profile, your memberships, your sign-in sessions, your own
          actions and your picture. It stays for 7 days and then it is removed.
        </Trans>
      </p>
      <Button
        rank="primary"
        data-testid="my-export-request"
        busy={asking.pending}
        aria-disabled={asking.pending || !asking.online}
        onPress={() => void asking.run()}
      >
        <Trans id="data_export.request">Request an export</Trans>
      </Button>
      {asking.failure ? (
        <ErrorPanel focusOnMount error={asking.failure} {...exportCopy(asking.failure)} />
      ) : null}
      <Listed state={load.state} reload={load.reload} shape="form">
        {(row) => <Newest row={row} poll={load.poll} />}
      </Listed>
    </section>
  );
}

function erasureCopy(error: ApiError) {
  if (error.details?.reason === "sole_owner")
    return { what: <Trans id="account.data.sole_owner.what">You are the only Owner of something</Trans> };
  if (error.details?.reason === "last_admin")
    return {
      what: <Trans id="account.data.last_admin.what">You are the last admin of this server</Trans>,
      meaning: (
        <>
          <Trans id="account.data.last_admin.meaning">
            Nobody could run the server without you. Make another admin first, then ask again. On the server,
            run:
          </Trans>{" "}
          <AdminCommand />
        </>
      ),
    };
  return changeCopy(error);
}

// The person's own personal workspaces. One goes with the account only while nobody else is in it.
function usePersonalWorkspaces() {
  const shell = useRouteLoaderData<ShellData>(SHELL_ROUTE_ID);
  if (!shell || "error" in shell) return [];
  return shell.workspaces.filter((one) => one.organization_type === "personal" && one.role === "owner");
}

const someMembers = z.array(z.unknown());

// Named unless the list shows others in it: a list that cannot be read never hides what may be deleted.
function GoesWithAccount({ workspace }: { workspace: { id: string; name: string } }) {
  const members = useLoad(
    someMembers,
    `/api/v1/workspaces/${workspace.id}/members?limit=100`,
    0,
    requestPages,
  );
  if (members.state.status === "done" && members.state.data.length > 1) return null;
  const name = isolate(workspace.name);
  return (
    <p>
      <Trans id="account.data.erasure.with_it">
        {name} is deleted with it: its posts, files and channels. What is already live on the networks stays
        there.
      </Trans>
    </p>
  );
}

function ErasureEffects() {
  const personal = usePersonalWorkspaces();
  return (
    <>
      <p>
        <Trans id="account.data.erasure.goes">
          Your account and your memberships of every workspace and organization are deleted.
        </Trans>
      </p>
      {personal.map((workspace) => (
        <GoesWithAccount key={workspace.id} workspace={workspace} />
      ))}
      <p>
        <Trans id="account.data.erasure.stays">
          Posts in a workspace you share stay there. Copies in backups age out after 35 days.
        </Trans>
      </p>
      <p>
        <Trans id="account.data.erasure.final">This cannot be undone.</Trans>
      </p>
    </>
  );
}

function ErasureDialog({
  isOpen,
  onClose,
  onQueued,
}: {
  isOpen: boolean;
  onClose: () => void;
  onQueued: () => void;
}) {
  const { t } = useLingui();
  const email = useRouteLoaderData<Session>(SESSION_ROUTE_ID)?.user.email ?? "";
  const stepUp = useStepUp();
  const [post] = useState(keyedPost);
  const run = async () => {
    await stepUp(() => post(asked, "/api/v1/me/erasure", { confirm: true }));
    onQueued();
  };
  return (
    <TypedConfirm
      title={<Trans id="account.data.erasure.dialog_title">Erase your account?</Trans>}
      expected={email}
      field={{
        label: t({ id: "account.data.erasure.field", message: "Type your email address to confirm" }),
        expected: (
          <Trans id="account.data.erasure.expected">
            Your address is <DirText dir="ltr">{email}</DirText>.
          </Trans>
        ),
        need: t({
          id: "account.data.erasure.need",
          message: "Type your email address exactly to continue.",
        }),
      }}
      copyFor={erasureCopy}
      label={<Trans id="account.data.erasure.confirm">Erase my account</Trans>}
      isOpen={isOpen}
      onClose={onClose}
      run={run}
    >
      <ErasureEffects />
    </TypedConfirm>
  );
}

function ErasureSection() {
  const [open, setOpen] = useState(false);
  const [queued, setQueued] = useState(false);
  // The button that opened the dialog is gone, so once it has closed the focus goes to the page.
  useEffect(() => {
    if (queued && !open) document.getElementById("main")?.focus();
  }, [queued, open]);
  return (
    <section className="flex flex-col items-start gap-3" aria-labelledby="erasure-title">
      <h2 id="erasure-title" className="font-heading text-xl">
        <Trans id="account.data.erasure.title">Erase your account</Trans>
      </h2>
      <ErasureEffects />
      {queued ? null : (
        <Button rank="danger" data-testid="erasure-open" onPress={() => setOpen(true)}>
          <Trans id="account.data.erasure.confirm">Erase my account</Trans>
        </Button>
      )}
      {/* In place before the answer: a region added with its words is not announced. */}
      <p role="status" data-testid="erasure-queued">
        {queued ? (
          <Trans id="account.data.erasure.queued">
            Your request is in. The account is erased within a minute, and you are signed out then.
          </Trans>
        ) : null}
      </p>
      <ErasureDialog isOpen={open} onClose={() => setOpen(false)} onQueued={() => setQueued(true)} />
    </section>
  );
}

export function DataPage() {
  return (
    <div className="flex max-w-prose flex-col gap-7">
      <h1 className="font-heading text-2xl">
        <Trans id="account.data.title">Your data</Trans>
      </h1>
      <ExportSection />
      <ErasureSection />
    </div>
  );
}
