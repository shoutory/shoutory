import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { type ReactNode, useState } from "react";
import { type ZodType, z } from "zod";
import { readZone } from "../../account/prefs";
import { unasked, useLoad } from "../../account/use-load";
import { type ApiError, request } from "../../http/client";
import { formatNumber } from "../../i18n/i18n";
import { useCan, useShellData, type Workspace } from "../../shell/shell-data";
import { Button } from "../../ui/button";
import { ConfirmChange, changeCopy, Listed, useChange, useSubmissionKey } from "../../ui/change-actions";
import { Dialog } from "../../ui/dialog";
import { DirText } from "../../ui/dir-text";
import { EmptyState } from "../../ui/empty-state";
import { ErrorPanel } from "../../ui/error-panel";
import { keepPlace } from "../../ui/keep-place";
import { LocalizedDateTime, useFormatPrefs } from "../../ui/localized";
import { Select } from "../../ui/select";
import { SendLink } from "../../ui/send-link";
import { TextField } from "../../ui/text-field";
import { type ProviderInfo, useProviders } from "../channels/channel-facts";

// The links a client opens without a seat: a calendar of planned posts, a one-post preview and a connect link where the
// client connects their own account. A link is shown once, when it is made; the list afterwards holds what tells links
// apart and nothing that opens one.
type Kind = "calendar" | "preview" | "connect";
const DAYS = [7, 14, 30, 90] as const;
const PAGE = 50;
const linkRow = z.object({
  id: z.string(),
  kind: z.enum(["calendar", "preview", "connect"]),
  expires_at: z.iso.datetime({ offset: true }),
  revoked_at: z.iso.datetime({ offset: true }).nullable(),
  consumed_at: z.iso.datetime({ offset: true }).nullable(),
  created_at: z.iso.datetime({ offset: true }),
  post_title: z.string().nullable(),
  provider_id: z.string().nullable().default(null),
  instance_host: z.string().nullable().default(null),
});
export const linkPage = z.object({
  data: z.array(linkRow),
  meta: z.object({ next_cursor: z.string().nullable() }),
});
const created = z.object({ url: z.string() });
const revoked = z.object({ id: z.string() });
type Row = z.infer<typeof linkRow>;
type Page = z.infer<typeof linkPage>;
const readPage = (schema: ZodType<Page>, path: string) => request(schema, path, { envelope: false });

function failureCopy(error: ApiError) {
  if (error.details?.reason === "idempotency_key_consumed")
    return {
      what: <Trans id="client_links.consumed.what">The link was already made</Trans>,
      meaning: (
        <Trans id="client_links.consumed.meaning">
          It is in the list. Its address was shown only once: revoke it and make another if you did not copy
          it.
        </Trans>
      ),
    };
  if (error.code === "limit_reached")
    return { what: <Trans id="client_links.cap.what">We could not make the link</Trans> };
  return changeCopy(error);
}

// The sentence that goes with a link says what it opens; only a calendar names the workspace.
function useSentence(kind: Kind, workspaceId: string): string {
  const { t } = useLingui();
  const data = useShellData();
  const name = "error" in data ? "" : (data.workspaces.find((one) => one.id === workspaceId)?.name ?? "");
  if (kind === "calendar") return t({ id: "send_link.calendar", message: `See the calendar of ${name}:` });
  if (kind === "preview") return t({ id: "send_link.preview", message: "See the post before it goes out:" });
  return t({ id: "send_link.connect", message: "Connect your account here:" });
}

function Made(props: { url: string; kind: Kind; workspaceId: string; onClose: () => void }) {
  const { url, onClose } = props;
  const message = useSentence(props.kind, props.workspaceId);
  return (
    <div className="flex flex-col gap-5">
      <p role="status" data-testid="client-link-once">
        <Trans id="client_links.once">
          This link is shown only now. Copy it and send it to your client; it cannot be shown again.
        </Trans>
      </p>
      <SendLink link={url} message={message} testId="client-link-address" />
      <div className="flex flex-wrap justify-end gap-3">
        <Button onPress={onClose}>
          <Trans id="client_links.done">Done</Trans>
        </Button>
      </div>
    </div>
  );
}

type Providers = ReadonlyMap<string, ProviderInfo>;

// The provider a connect link connects, the host it fixes where the provider has hosts, and the account the agency
// expects, which is optional.
function useConnectFacts(providers: Providers) {
  const [provider, setProvider] = useState([...providers.keys()][0] ?? "");
  const [host, setHost] = useState("");
  const [expected, setExpected] = useState("");
  const needsHost = providers.get(provider)?.needsHost === true;
  const body = () => ({
    provider_id: provider,
    ...(needsHost ? { instance_host: host.trim() } : {}),
    ...(expected.trim() === "" ? {} : { expected_account: expected.trim() }),
  });
  return { provider, setProvider, host, setHost, expected, setExpected, needsHost, body };
}

function ConnectFields({
  providers,
  facts,
}: {
  providers: Providers;
  facts: ReturnType<typeof useConnectFacts>;
}) {
  const { t } = useLingui();
  return (
    <>
      <Select
        label={t({ id: "client_links.provider", message: "Platform" })}
        testId="client-link-provider"
        value={facts.provider}
        onChange={facts.setProvider}
        options={[...providers].map(([id, info]) => ({ value: id, label: info.name }))}
      />
      {facts.needsHost ? (
        <TextField
          label={t({ id: "client_links.host", message: "Server address" })}
          testId="client-link-host"
          placeholder={t({ id: "client_links.ph.host", message: "social.example" })}
          value={facts.host}
          onChange={facts.setHost}
          ltr
        />
      ) : null}
      <TextField
        label={t({ id: "client_links.expected", message: "Account you expect (optional)" })}
        testId="client-link-expected"
        placeholder={t({ id: "client_links.ph.expected", message: "name@social.example" })}
        value={facts.expected}
        onChange={facts.setExpected}
        ltr
      />
    </>
  );
}

interface CreateProps {
  workspaceId: string;
  kind: Kind;
  postId?: string;
  providers: Providers;
  onMade: () => void;
  onClose: () => void;
}

function useCreate(props: CreateProps, days: string, facts: ReturnType<typeof useConnectFacts>) {
  const [url, setUrl] = useState<string | null>(null);
  const submission = useSubmissionKey();
  const create = useChange(
    async () => {
      const body = {
        kind: props.kind,
        expires_in_days: Number(days),
        ...(props.postId === undefined ? {} : { post_id: props.postId }),
        ...(props.kind === "connect" ? facts.body() : {}),
      };
      const made = await request(created, `/api/v1/workspaces/${props.workspaceId}/share-links`, {
        method: "POST",
        body,
        idempotencyKey: submission.keyFor(body),
      });
      submission.done();
      setUrl(made.url);
      props.onMade();
    },
    (error) => {
      // The link exists: the request that made it is spent, so a new press is a new request, and the list shows it.
      if (error.details?.reason === "idempotency_key_consumed") {
        submission.done();
        props.onMade();
      }
    },
  );
  return { create, url };
}

function CreateForm(props: CreateProps) {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  const [days, setDays] = useState("14");
  const facts = useConnectFacts(props.providers);
  const { create, url } = useCreate(props, days, facts);
  if (url !== null)
    return <Made url={url} kind={props.kind} workspaceId={props.workspaceId} onClose={props.onClose} />;
  return (
    <div className="flex flex-col gap-5">
      <p>
        {props.kind === "calendar" ? (
          <Trans id="client_links.about_calendar">
            The client sees the planned posts of this workspace, read only. Opening the link on a new device
            ends it on the old one.
          </Trans>
        ) : null}
        {props.kind === "preview" ? (
          <Trans id="client_links.about_preview">
            The client sees this post as it is now, and may leave one comment. The link opens on one device
            only.
          </Trans>
        ) : null}
        {props.kind === "connect" ? (
          <Trans id="client_links.about_connect">
            The client connects their own account, on as many devices as they like. The channel waits for you
            to confirm it before any post goes out through it.
          </Trans>
        ) : null}
      </p>
      {props.kind === "connect" ? <ConnectFields providers={props.providers} facts={facts} /> : null}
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
          rank="primary"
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

/** The post page's action: whoever may make client links, outside a personal organization. */
export function SharePreviewButton({ workspaceId, postId }: { workspaceId: string; postId: string }) {
  const data = useShellData();
  const allowed = useCan(workspaceId, "share.manage");
  if ("error" in data) return null;
  const workspace = data.workspaces.find((candidate) => candidate.id === workspaceId);
  if (!workspace || workspace.organization_type === "personal" || !allowed) return null;
  return (
    <MakeClientLink workspaceId={workspaceId} kind="preview" postId={postId} providers={NO_PROVIDERS}>
      <Trans id="client_links.make_preview">Share preview</Trans>
    </MakeClientLink>
  );
}

// A button that opens the dialog making one link; a preview names its post.
const NO_PROVIDERS: Providers = new Map();

function MakeClientLink({
  workspaceId,
  kind,
  postId,
  providers,
  onMade = () => undefined,
  children,
}: {
  workspaceId: string;
  kind: Kind;
  postId?: string;
  providers: Providers;
  onMade?: () => void;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const title = {
    calendar: <Trans id="client_links.title_calendar">Share the calendar</Trans>,
    preview: <Trans id="client_links.title_preview">Share this post</Trans>,
    connect: <Trans id="client_links.title_connect">Share a connect link</Trans>,
  }[kind];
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
          providers={providers}
          onMade={onMade}
          onClose={() => setOpen(false)}
        />
      </Dialog>
    </>
  );
}

type LinkStatus = "revoked" | "expired" | "opened" | "active";

function statusOf(row: Row, now: number): LinkStatus {
  if (row.revoked_at !== null) return "revoked";
  if (new Date(row.expires_at).getTime() < now) return "expired";
  return row.kind === "preview" && row.consumed_at !== null ? "opened" : "active";
}

function Status({ status }: { status: LinkStatus }) {
  if (status === "revoked") return <Trans id="client_links.status.revoked">Revoked</Trans>;
  if (status === "expired") return <Trans id="client_links.status.expired">Expired</Trans>;
  if (status === "opened") return <Trans id="client_links.status.opened">Opened</Trans>;
  return <Trans id="client_links.status.active">Active</Trans>;
}

function Label({ row, names }: { row: Row; names: Providers }) {
  if (row.kind === "connect") {
    const provider = row.provider_id ?? "";
    return (
      <>
        <Trans id="client_links.kind_connect">Connect link</Trans>
        {": "}
        <DirText>{names.get(provider)?.name ?? provider}</DirText>
        {row.instance_host === null ? null : (
          <>
            {" · "}
            <DirText dir="ltr">{row.instance_host}</DirText>
          </>
        )}
      </>
    );
  }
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

function Table({ rows, names, onRevoke }: { rows: Row[]; names: Providers; onRevoke: (row: Row) => void }) {
  const { t } = useLingui();
  const now = Date.now();
  return (
    // biome-ignore lint/a11y/useSemanticElements: a region with a tab stop, so a keyboard can scroll a wide table
    <div
      role="region"
      aria-label={t({ id: "client_links.list", message: "Client links" })}
      className="relative overflow-x-auto"
      data-testid="client-links-scroll"
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroll container must be focusable to scroll by keyboard
      tabIndex={0}
    >
      <table
        aria-label={t({ id: "client_links.list", message: "Client links" })}
        className="w-full text-start"
      >
        <Columns />
        <tbody>
          {rows
            .map((row) => [row, statusOf(row, now)] as const)
            .map(([row, status]) => (
              <tr key={row.id} data-testid="client-link-row" data-kind={row.kind}>
                <td className="py-2 pe-5" id={`client-link-label-${row.id}`}>
                  <div className="min-w-40 max-w-80 break-words">
                    <Label row={row} names={names} />
                  </div>
                </td>
                <td className="py-2 pe-5">
                  <Status status={status} />
                </td>
                <td className="py-2 pe-5 whitespace-nowrap">
                  <LocalizedDateTime value={new Date(row.expires_at)} timeZone={readZone()} />
                </td>
                <td className="py-2 whitespace-nowrap">
                  {status === "active" || status === "opened" ? (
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
    <div ref={keepPlace} className="flex flex-col gap-3">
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

/** The state of the links list and its filter, owned by the page so its first read ends with the others on the screen. */
export function useClientLinks(workspaceId: string, allowed: boolean) {
  const [stamp, setStamp] = useState(0);
  const [kind, setKind] = useState("all");
  const { names, ended: namesEnded } = useProviders(workspaceId, allowed);
  const filter = kind === "all" ? "" : `&kind=${kind}`;
  const path = `/api/v1/workspaces/${workspaceId}/share-links?limit=${PAGE}${filter}`;
  const load = useLoad(linkPage, path, stamp, allowed ? readPage : unasked);
  return { kind, setKind, names, namesEnded, path, load, refresh: () => setStamp((now) => now + 1) };
}
export type ClientLinksState = ReturnType<typeof useClientLinks>;

function Rows(props: {
  path: string;
  load: ClientLinksState["load"];
  names: Providers;
  onRevoke: (row: Row) => void;
}) {
  const { path, names, onRevoke } = props;
  const { state, reload } = props.load;
  // Pages read after the first belong to the answer they followed: a reload of the first page drops them.
  const [later, setLater] = useState<{ after: unknown; rows: Row[]; cursor: string | null } | null>(null);
  const extra = later?.after === state ? later : null;
  return (
    <Listed state={state} reload={reload} shape="table">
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
            <Table rows={rows} names={names} onRevoke={onRevoke} />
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

// The ways to make a link and the filter of the list. A connect link is offered only when a provider can be linked.
function Actions(props: {
  workspaceId: string;
  linkable: Providers;
  kind: string;
  onKind: (kind: string) => void;
  onMade: () => void;
}) {
  const { t } = useLingui();
  return (
    <div className="flex flex-wrap items-end gap-5">
      <MakeClientLink
        workspaceId={props.workspaceId}
        kind="calendar"
        providers={NO_PROVIDERS}
        onMade={props.onMade}
      >
        <Trans id="client_links.make_calendar">Share the calendar</Trans>
      </MakeClientLink>
      {props.linkable.size === 0 ? null : (
        <MakeClientLink
          workspaceId={props.workspaceId}
          kind="connect"
          providers={props.linkable}
          onMade={props.onMade}
        >
          <Trans id="client_links.make_connect">Share a connect link</Trans>
        </MakeClientLink>
      )}
      <Select
        label={t({ id: "client_links.filter", message: "Show" })}
        testId="client-link-kind"
        value={props.kind}
        onChange={props.onKind}
        options={[
          { value: "all", label: t({ id: "client_links.filter_all", message: "All links" }) },
          { value: "calendar", label: t({ id: "client_links.filter_calendar", message: "Calendar links" }) },
          { value: "preview", label: t({ id: "client_links.filter_preview", message: "Post links" }) },
          { value: "connect", label: t({ id: "client_links.filter_connect", message: "Connect links" }) },
        ]}
      />
    </div>
  );
}

export function ClientLinks(props: { workspace: Workspace; links: ClientLinksState; onHeading: () => void }) {
  const { workspace, onHeading } = props;
  const { kind, setKind, names, refresh } = props.links;
  const [revoking, setRevoking] = useState<Row | null>(null);
  const linkable = new Map([...names].filter(([, info]) => info.linkable));
  const run = async () => {
    const path = `/api/v1/workspaces/${workspace.id}/share-links/${revoking?.id}/revoke`;
    await request(revoked, path, { method: "POST" });
    refresh();
  };
  return (
    <section className="flex flex-col gap-5">
      <h2 className="font-heading text-xl">
        <Trans id="client_links.heading">Shared links</Trans>
      </h2>
      <Actions workspaceId={workspace.id} linkable={linkable} kind={kind} onKind={setKind} onMade={refresh} />
      <Rows path={props.links.path} load={props.links.load} names={names} onRevoke={setRevoking} />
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
