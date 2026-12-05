import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { type ReactNode, useState } from "react";
import { type ZodType, z } from "zod";
import { readZone } from "../../account/prefs";
import { useLoad } from "../../account/use-load";
import { type ApiError, request } from "../../http/client";
import { formatNumber } from "../../i18n/i18n";
import { ConfirmChange, changeCopy, Listed, useChange } from "../../settings/member-actions";
import { useCan, useShellData, type Workspace } from "../../shell/shell-data";
import { Button } from "../../ui/button";
import { Dialog } from "../../ui/dialog";
import { DirText } from "../../ui/dir-text";
import { EmptyState } from "../../ui/empty-state";
import { ErrorPanel } from "../../ui/error-panel";
import { LocalizedDateTime, useFormatPrefs } from "../../ui/localized";
import { Select } from "../../ui/select";
import { TextField } from "../../ui/text-field";

// The links a client opens without a seat: a calendar of planned posts and a one-post preview. A link is shown once,
// when it is made; the list afterwards holds what tells links apart and nothing that opens one.
type Kind = "calendar" | "preview";
const DAYS = [7, 14, 30, 90] as const;
const PAGE = 50;
const linkRow = z.object({
  id: z.string(),
  kind: z.enum(["calendar", "preview"]),
  expires_at: z.iso.datetime({ offset: true }),
  revoked_at: z.iso.datetime({ offset: true }).nullable(),
  consumed_at: z.iso.datetime({ offset: true }).nullable(),
  created_at: z.iso.datetime({ offset: true }),
  post_title: z.string().nullable(),
});
const linkPage = z.object({ data: z.array(linkRow), meta: z.object({ next_cursor: z.string().nullable() }) });
const created = z.object({ url: z.string() });
const revoked = z.object({ id: z.string() });
type Row = z.infer<typeof linkRow>;
type Page = z.infer<typeof linkPage>;
const readPage = (schema: ZodType<Page>, path: string) => request(schema, path, { envelope: false });

function failureCopy(error: ApiError) {
  if (error.code === "limit_reached")
    return {
      what: <Trans id="client_links.cap.what">We could not make the link</Trans>,
      meaning: (
        <Trans id="client_links.cap.meaning">
          This workspace already has the most live links it can hold. Revoke one first.
        </Trans>
      ),
    };
  return changeCopy(error);
}

function Made({ url, onClose }: { url: string; onClose: () => void }) {
  const { t } = useLingui();
  const [copied, setCopied] = useState<"yes" | "no" | null>(null);
  const copy = () =>
    navigator.clipboard.writeText(url).then(
      () => setCopied("yes"),
      () => setCopied("no"),
    );
  return (
    <div className="flex flex-col gap-5">
      <p role="status" data-testid="client-link-once">
        <Trans id="client_links.once">
          This link is shown only now. Copy it and send it to your client; it cannot be shown again.
        </Trans>
      </p>
      <TextField
        label={t({ id: "client_links.address", message: "Link" })}
        value={url}
        isReadOnly
        ltr
        testId="client-link-address"
      />
      {copied === null ? null : (
        <p role="status">
          {copied === "yes" ? (
            <Trans id="client_links.copied">Copied.</Trans>
          ) : (
            <Trans id="client_links.copy_failed">Could not copy. Select the link and copy it.</Trans>
          )}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-3">
        <Button data-testid="client-link-copy" onPress={copy}>
          <Trans id="client_links.copy">Copy link</Trans>
        </Button>
        <Button onPress={onClose}>
          <Trans id="client_links.done">Done</Trans>
        </Button>
      </div>
    </div>
  );
}

function CreateForm(props: {
  workspaceId: string;
  kind: Kind;
  postId?: string;
  onMade: () => void;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  const [days, setDays] = useState("14");
  const [url, setUrl] = useState<string | null>(null);
  const create = useChange(async () => {
    const body = {
      kind: props.kind,
      expires_in_days: Number(days),
      ...(props.postId === undefined ? {} : { post_id: props.postId }),
    };
    const made = await request(created, `/api/v1/workspaces/${props.workspaceId}/share-links`, {
      method: "POST",
      body,
    });
    setUrl(made.url);
    props.onMade();
  });
  if (url !== null) return <Made url={url} onClose={props.onClose} />;
  return (
    <div className="flex flex-col gap-5">
      <p>
        {props.kind === "calendar" ? (
          <Trans id="client_links.about_calendar">
            The client sees the planned posts of this workspace, read only. Opening the link on a new device
            ends it on the old one.
          </Trans>
        ) : (
          <Trans id="client_links.about_preview">
            The client sees this post as it is now, and may leave one comment. The link opens on one device
            only.
          </Trans>
        )}
      </p>
      <Select
        label={t({ id: "client_links.expires", message: "The link works for" })}
        testId="client-link-days"
        value={days}
        onChange={setDays}
        options={DAYS.map((count) => ({
          value: String(count),
          label: t({
            id: "client_links.days",
            message: plural(count, { one: "1 day", other: `${formatNumber(count, prefs)} days` }),
          }),
        }))}
      />
      {create.failure ? (
        <ErrorPanel focusOnMount error={create.failure} {...failureCopy(create.failure)} />
      ) : null}
      <div className="flex flex-wrap justify-end gap-3">
        <Button onPress={props.onClose}>
          <Trans id="client_links.cancel">Cancel</Trans>
        </Button>
        <Button
          data-testid="client-link-create"
          busy={create.pending}
          aria-disabled={create.pending || !create.online}
          onPress={() => void create.run()}
        >
          <Trans id="client_links.create">Make the link</Trans>
        </Button>
      </div>
    </div>
  );
}

/** The post page's action: shown where the share links page is (a manager, not a personal organization). */
export function SharePreviewButton({ workspaceId, postId }: { workspaceId: string; postId: string }) {
  const data = useShellData();
  const allowed = useCan(workspaceId, "settings.manage");
  if ("error" in data) return null;
  const workspace = data.workspaces.find((candidate) => candidate.id === workspaceId);
  if (!workspace || workspace.organization_type === "personal" || !allowed) return null;
  return (
    <MakeClientLink workspaceId={workspaceId} kind="preview" postId={postId}>
      <Trans id="client_links.make_preview">Share preview</Trans>
    </MakeClientLink>
  );
}

// A button that opens the dialog making one link; a preview names its post.
function MakeClientLink({
  workspaceId,
  kind,
  postId,
  onMade = () => undefined,
  children,
}: {
  workspaceId: string;
  kind: Kind;
  postId?: string;
  onMade?: () => void;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const title =
    kind === "calendar" ? (
      <Trans id="client_links.title_calendar">Share the calendar</Trans>
    ) : (
      <Trans id="client_links.title_preview">Share this post</Trans>
    );
  return (
    <>
      <Button data-testid={`make-${kind}-link`} onPress={() => setOpen(true)}>
        {children}
      </Button>
      <Dialog title={title} isOpen={open} onOpenChange={setOpen}>
        <CreateForm
          workspaceId={workspaceId}
          kind={kind}
          {...(postId === undefined ? {} : { postId })}
          onMade={onMade}
          onClose={() => setOpen(false)}
        />
      </Dialog>
    </>
  );
}

function statusOf(row: Row): "revoked" | "expired" | "opened" | "active" {
  if (row.revoked_at !== null) return "revoked";
  if (new Date(row.expires_at).getTime() < Date.now()) return "expired";
  return row.kind === "preview" && row.consumed_at !== null ? "opened" : "active";
}

function Status({ row }: { row: Row }) {
  const status = statusOf(row);
  if (status === "revoked") return <Trans id="client_links.status.revoked">Revoked</Trans>;
  if (status === "expired") return <Trans id="client_links.status.expired">Expired</Trans>;
  if (status === "opened") return <Trans id="client_links.status.opened">Opened</Trans>;
  return <Trans id="client_links.status.active">Active</Trans>;
}

function Label({ row }: { row: Row }) {
  if (row.kind === "preview")
    return (
      <>
        <Trans id="client_links.kind_preview">Post preview</Trans>
        {row.post_title ? (
          <>
            {": "}
            <DirText>{row.post_title}</DirText>
          </>
        ) : null}
      </>
    );
  return (
    <>
      <Trans id="client_links.kind_calendar">Calendar</Trans>
      {", "}
      <LocalizedDateTime value={new Date(row.created_at)} timeZone={readZone()} />
    </>
  );
}

function Columns() {
  return (
    <thead>
      <tr>
        <th className="pe-5 text-start">
          <Trans id="client_links.col.link">Link</Trans>
        </th>
        <th className="pe-5 text-start">
          <Trans id="client_links.col.status">Status</Trans>
        </th>
        <th className="pe-5 text-start">
          <Trans id="client_links.col.expires">Works until</Trans>
        </th>
        <th className="sr-only">
          <Trans id="client_links.col.action">Action</Trans>
        </th>
      </tr>
    </thead>
  );
}

function Table({ rows, onRevoke }: { rows: Row[]; onRevoke: (row: Row) => void }) {
  const { t } = useLingui();
  return (
    <div className="overflow-x-auto" data-testid="client-links-scroll">
      <table
        aria-label={t({ id: "client_links.list", message: "Client links" })}
        className="w-full text-start"
      >
        <Columns />
        <tbody>
          {rows.map((row) => (
            <tr key={row.id} data-testid="client-link-row" data-kind={row.kind}>
              <td className="py-2 pe-5 wrap-anywhere" id={`client-link-label-${row.id}`}>
                <Label row={row} />
              </td>
              <td className="py-2 pe-5">
                <Status row={row} />
              </td>
              <td className="py-2 pe-5">
                <LocalizedDateTime value={new Date(row.expires_at)} timeZone={readZone()} />
              </td>
              <td className="py-2">
                {["active", "opened"].includes(statusOf(row)) ? (
                  <Button
                    id={`client-link-revoke-${row.id}`}
                    aria-labelledby={`client-link-revoke-${row.id} client-link-label-${row.id}`}
                    onPress={() => onRevoke(row)}
                  >
                    <Trans id="client_links.revoke">Revoke</Trans>
                  </Button>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function More({ path, onRead }: { path: string; onRead: (page: Page) => void }) {
  const more = useChange(async () => onRead(await readPage(linkPage, path)));
  return (
    <div className="flex flex-col gap-3">
      {more.failure ? <ErrorPanel focusOnMount error={more.failure} {...changeCopy(more.failure)} /> : null}
      <div>
        <Button
          busy={more.pending}
          aria-disabled={more.pending || !more.online}
          onPress={() => void more.run()}
        >
          <Trans id="client_links.load_more">Load more</Trans>
        </Button>
      </div>
    </div>
  );
}

function Rows({ path, stamp, onRevoke }: { path: string; stamp: number; onRevoke: (row: Row) => void }) {
  const { state, reload } = useLoad(linkPage, path, stamp, readPage);
  // Pages read after the first belong to the answer they followed: a reload of the first page drops them.
  const [later, setLater] = useState<{ after: unknown; rows: Row[]; cursor: string | null } | null>(null);
  const extra = later?.after === state ? later : null;
  return (
    <Listed state={state} reload={reload}>
      {(first) => {
        const rows = [...first.data, ...(extra?.rows ?? [])];
        const cursor = extra ? extra.cursor : first.meta.next_cursor;
        if (rows.length === 0)
          return (
            <EmptyState kind="first-use" title={<Trans id="client_links.empty">No client links</Trans>}>
              <Trans id="client_links.empty_body">A calendar or post link you make appears here.</Trans>
            </EmptyState>
          );
        return (
          <>
            <Table rows={rows} onRevoke={onRevoke} />
            {cursor === null ? null : (
              <More
                path={`${path}&cursor=${encodeURIComponent(cursor)}`}
                onRead={(next) =>
                  setLater({
                    after: state,
                    rows: [...(extra?.rows ?? []), ...next.data],
                    cursor: next.meta.next_cursor,
                  })
                }
              />
            )}
          </>
        );
      }}
    </Listed>
  );
}

export function ClientLinks({ workspace, onHeading }: { workspace: Workspace; onHeading: () => void }) {
  const { t } = useLingui();
  const [stamp, setStamp] = useState(0);
  const [kind, setKind] = useState("all");
  const [revoking, setRevoking] = useState<Row | null>(null);
  const refresh = () => setStamp((now) => now + 1);
  const filter = kind === "all" ? "" : `&kind=${kind}`;
  const run = async () => {
    const path = `/api/v1/workspaces/${workspace.id}/share-links/${revoking?.id}/revoke`;
    await request(revoked, path, { method: "POST" });
    refresh();
  };
  return (
    <section className="flex flex-col gap-5">
      <h2 className="font-heading text-xl">
        <Trans id="client_links.heading">Calendar and post links</Trans>
      </h2>
      <div className="flex flex-wrap items-end gap-5">
        <MakeClientLink workspaceId={workspace.id} kind="calendar" onMade={refresh}>
          <Trans id="client_links.make_calendar">Share the calendar</Trans>
        </MakeClientLink>
        <Select
          label={t({ id: "client_links.filter", message: "Show" })}
          testId="client-link-kind"
          value={kind}
          onChange={setKind}
          options={[
            { value: "all", label: t({ id: "client_links.filter_all", message: "All links" }) },
            {
              value: "calendar",
              label: t({ id: "client_links.filter_calendar", message: "Calendar links" }),
            },
            { value: "preview", label: t({ id: "client_links.filter_preview", message: "Post links" }) },
          ]}
        />
      </div>
      <Rows
        path={`/api/v1/workspaces/${workspace.id}/share-links?limit=${PAGE}${filter}`}
        stamp={stamp}
        onRevoke={setRevoking}
      />
      <ConfirmChange
        title={<Trans id="client_links.revoke_title">Revoke this link?</Trans>}
        label={<Trans id="client_links.revoke">Revoke</Trans>}
        isOpen={revoking !== null}
        onClose={() => setRevoking(null)}
        run={run}
        onDone={onHeading}
      >
        <Trans id="client_links.revoke_body">
          The link stops working at once, for anyone who has it open.
        </Trans>
      </ConfirmChange>
    </section>
  );
}
