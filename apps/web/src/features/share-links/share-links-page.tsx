import { Trans, useLingui } from "@lingui/react/macro";
import { useRef, useState } from "react";
import { Form } from "react-aria-components";
import { useParams } from "react-router";
import { type ZodType, z } from "zod";
import { readZone } from "../../account/prefs";
import { unasked, useLoad } from "../../account/use-load";
import { SubmitButton } from "../../auth/auth-frame";
import { useInstanceMode } from "../../auth/instance-mode";
import { type ApiError, request, requestPages } from "../../http/client";
import { NotFoundPage } from "../../pages/system-pages";
import { useCan, useCanOpenShareLinks, useShellData, type Workspace } from "../../shell/shell-data";
import { Button } from "../../ui/button";
import {
  ConfirmChange,
  changeCopy,
  Listed,
  useChange,
  useHeadingFocus,
  useSubmissionKey,
} from "../../ui/change-actions";
import { Dialog } from "../../ui/dialog";
import { DirText } from "../../ui/dir-text";
import { EmptyState } from "../../ui/empty-state";
import { ErrorPanel } from "../../ui/error-panel";
import { keepPlace } from "../../ui/keep-place";
import { LoadingStatus, useFirstSettled } from "../../ui/loading-status";
import { LocalizedDateTime } from "../../ui/localized";
import { Select } from "../../ui/select";
import { TextField } from "../../ui/text-field";
import { ClientLinks, type ClientLinksState, useClientLinks } from "./client-links";
import { ContactStatus } from "./contact-status";
import { HandedLinkDialog, HandedSwitch, handedSchema, type LinkTarget } from "./handed-links";

const workspaceLocale = z.object({ portal_default_locale: z.enum(["en", "ar"]) });
const MAX_EMAIL = 254;
const MAX_NAME = 200;
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const REVIEW_SCOPE = "workspace_review_scope";

export const contactsSchema = z.array(
  z.object({
    id: z.string(),
    email: z.string(),
    display_name: z.string().nullable(),
    status: z.string(),
    needed_in_steps: z.array(z.number()),
  }),
);
const grantsSchema = z.array(
  z.object({
    id: z.string(),
    portal_contact_id: z.string(),
    contact_email: z.string(),
    scope: z.string(),
    expires_at: z.iso.datetime({ offset: true }),
    revoked_at: z.iso.datetime({ offset: true }).nullable(),
    token_consumed_at: z.iso.datetime({ offset: true }).nullable(),
    handed: z.boolean(),
    // A copied link whose maker may no longer make one.
    stopped: z.boolean(),
  }),
);
export const grantPage = z.object({
  data: grantsSchema,
  meta: z.object({ next_cursor: z.string().nullable() }),
});
const made = z.object({ id: z.string() });
type Contact = z.infer<typeof contactsSchema>[number];
type Grant = z.infer<typeof grantsSchema>[number];
type GrantPage = z.infer<typeof grantPage>;

// The list is read one page at a time, newest first; a long one is never fetched whole.
const GRANT_PAGE = 50;
const readPage = (schema: ZodType<GrantPage>, path: string) => request(schema, path, { envelope: false });

function linkCopy(error: ApiError) {
  if (error.details?.reason === "contact_exists")
    return { what: <Trans id="share_links.exists.what">That contact already exists</Trans> };
  if (error.details?.reason === "contact_disabled")
    return { what: <Trans id="share_links.contact.refused.what">This contact is disabled</Trans> };
  if (error.details?.reason === "handed_links_off")
    return { what: <Trans id="share_links.handed.turned_off.what">Copying links is turned off</Trans> };
  if (error.details?.reason === "contact_cap")
    return { what: <Trans id="share_links.cap.what">We could not add the contact</Trans> };
  if (error.code === "too_many_requests")
    return { what: <Trans id="share_links.limit.what">Too many links sent</Trans> };
  return changeCopy(error);
}

// Read once with the page, not each time the dialog opens.
function useDefaultLocale(workspaceId: string): string {
  const { i18n } = useLingui();
  const defaults = useLoad(workspaceLocale, `/api/v1/workspaces/${workspaceId}`);
  return defaults.state.status === "done" ? defaults.state.data.portal_default_locale : i18n.locale;
}

function LocaleSelect({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const { t } = useLingui();
  return (
    <Select
      label={t({ id: "share_links.language", message: "Language of the review pages" })}
      testId="contact-locale"
      value={value}
      onChange={onChange}
      options={[
        { value: "en", label: "English", lang: "en" },
        { value: "ar", label: "العربية", lang: "ar" },
      ]}
    />
  );
}

function AddContactForm({
  workspace,
  preset,
  onAdded,
}: {
  workspace: Workspace;
  preset: string;
  onAdded: () => void;
}) {
  const { t } = useLingui();
  const form = useRef<HTMLFormElement>(null);
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [invalid, setInvalid] = useState(false);
  const [chosen, setChosen] = useState<string | null>(null);
  const locale = chosen ?? preset;
  const add = useChange(async () => {
    const body = {
      email: email.trim(),
      ...(name.trim() === "" ? {} : { display_name: name.trim() }),
      locale,
    };
    await request(made, `/api/v1/workspaces/${workspace.id}/portal/contacts`, { method: "POST", body });
    onAdded();
  });
  return (
    <Form
      ref={form}
      validationBehavior="aria"
      onSubmit={(event) => {
        event.preventDefault();
        const bad = !EMAIL.test(email.trim());
        setInvalid(bad);
        if (bad) form.current?.querySelector<HTMLInputElement>('input[name="email"]')?.focus();
        else void add.run();
      }}
      className="flex flex-col gap-5"
    >
      <TextField
        label={t({ id: "share_links.email", message: "Email" })}
        name="email"
        type="email"
        maxLength={MAX_EMAIL}
        value={email}
        onChange={(value) => {
          setEmail(value);
          setInvalid(false);
        }}
        {...(invalid
          ? { errorMessage: t({ id: "share_links.email_bad", message: "Enter a valid email address." }) }
          : {})}
      />
      <TextField
        label={t({ id: "share_links.name", message: "Name (optional)" })}
        name="display_name"
        maxLength={MAX_NAME}
        value={name}
        onChange={setName}
      />
      <LocaleSelect value={locale} onChange={setChosen} />
      {add.failure ? <ErrorPanel focusOnMount error={add.failure} {...linkCopy(add.failure)} /> : null}
      <SubmitButton pending={add.pending} online={add.online}>
        <Trans id="share_links.add_submit">Add contact</Trans>
      </SubmitButton>
    </Form>
  );
}

function AddContact({ workspace, onAdded }: { workspace: Workspace; onAdded: () => void }) {
  const [open, setOpen] = useState(false);
  const preset = useDefaultLocale(workspace.id);
  return (
    <>
      <Button onPress={() => setOpen(true)}>
        <Trans id="share_links.add">Add contact</Trans>
      </Button>
      <Dialog
        title={<Trans id="share_links.add_title">Add a contact</Trans>}
        isOpen={open}
        onOpenChange={setOpen}
      >
        <AddContactForm
          workspace={workspace}
          preset={preset}
          onAdded={() => {
            setOpen(false);
            onAdded();
          }}
        />
      </Dialog>
    </>
  );
}

// One press, one named action: the button is busy while the server works and a failure is shown beside the row.
function SendButton({ label, path, onDone }: { label: string; path: string; onDone: () => void }) {
  const action = useChange(async () => {
    await request(made, path, { method: "POST" });
    onDone();
  });
  return (
    <>
      <Button
        busy={action.pending}
        aria-disabled={action.pending || !action.online}
        onPress={() => void action.run()}
      >
        {label}
      </Button>
      {action.failure ? (
        <ErrorPanel focusOnMount error={action.failure} {...linkCopy(action.failure)} />
      ) : null}
    </>
  );
}

/** The two ways a link reaches a client here: by mail, and copied by hand where the workspace allows it. */
interface Ways {
  readonly mail: boolean;
  /** Opens the dialog that shows a link; null where copying is off. */
  readonly show: ((target: LinkTarget) => void) | null;
}

function ContactRow({
  contact,
  workspace,
  ways,
  onSent,
}: {
  contact: Contact;
  workspace: Workspace;
  ways: Ways;
  onSent: () => void;
}) {
  const { show } = ways;
  const { t } = useLingui();
  const submission = useSubmissionKey();
  const issue = useChange(async () => {
    const body = { contact_id: contact.id, scope: REVIEW_SCOPE };
    await request(made, `/api/v1/workspaces/${workspace.id}/portal/grants`, {
      method: "POST",
      body,
      idempotencyKey: submission.keyFor(body),
    });
    submission.done();
    onSent();
  });
  const off = contact.status === "disabled";
  return (
    <tr>
      <td className="py-2">
        {/* One cell, so the buttons go under the contact where both do not fit and the address is not cut short. */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 max-w-80 break-words">
            {off ? (
              <div className="text-text-muted">
                <Trans id="share_links.contact.disabled">Disabled</Trans>
              </div>
            ) : null}
            {contact.display_name ? (
              <div>
                <DirText>{contact.display_name}</DirText>
              </div>
            ) : null}
            <DirText dir="ltr">{contact.email}</DirText>
          </div>
          <div className="flex flex-wrap gap-3">
            {ways.mail && !off ? (
              <Button
                busy={issue.pending}
                aria-disabled={issue.pending || !issue.online}
                onPress={() => void issue.run()}
              >
                {t({ id: "share_links.send", message: "Send a link" })}
              </Button>
            ) : null}
            {show && !off ? (
              <Button
                data-testid="contact-show-link"
                onPress={() => show({ id: contact.id, name: contact.display_name ?? contact.email })}
              >
                <Trans id="share_links.handed.show">Show a link</Trans>
              </Button>
            ) : null}
            <ContactStatus workspaceId={workspace.id} contact={contact} onChanged={onSent} />
          </div>
        </div>
        {issue.failure ? (
          <ErrorPanel focusOnMount error={issue.failure} {...linkCopy(issue.failure)} />
        ) : null}
      </td>
    </tr>
  );
}

function statusOf(grant: Grant): "revoked" | "expired" | "stopped" | "handed" | "opened" | "unused" {
  if (grant.revoked_at !== null) return "revoked";
  if (new Date(grant.expires_at).getTime() < Date.now()) return "expired";
  if (grant.stopped) return "stopped";
  if (grant.handed) return "handed";
  return grant.token_consumed_at === null ? "unused" : "opened";
}

function GrantStatus({ grant }: { grant: Grant }) {
  const status = statusOf(grant);
  if (status === "revoked") return <Trans id="share_links.status.revoked">Revoked</Trans>;
  if (status === "expired") return <Trans id="share_links.status.expired">Expired</Trans>;
  if (status === "stopped") return <Trans id="share_links.status.stopped">Stopped</Trans>;
  if (status === "handed") return <Trans id="share_links.status.handed">Handed over</Trans>;
  if (status === "opened") return <Trans id="share_links.status.opened">Opened</Trans>;
  return <Trans id="share_links.status.unused">Not opened</Trans>;
}

function GrantRow({
  grant,
  workspace,
  ways,
  onChanged,
  onRevoke,
}: {
  grant: Grant;
  workspace: Workspace;
  ways: Ways;
  onChanged: () => void;
  onRevoke: () => void;
}) {
  const { t } = useLingui();
  const { show } = ways;
  // A stopped link can come back with its maker's right, so it can still be revoked or replaced.
  const live = !["revoked", "expired"].includes(statusOf(grant));
  return (
    <tr data-testid="grant-row">
      <td className="py-2 pe-5">
        <div className="min-w-40 max-w-80 break-words">
          <DirText dir="ltr">{grant.contact_email}</DirText>
        </div>
      </td>
      <td className="py-2 pe-5">
        <GrantStatus grant={grant} />
      </td>
      <td className="py-2 pe-5 whitespace-nowrap">
        <LocalizedDateTime value={new Date(grant.expires_at)} timeZone={readZone()} />
      </td>
      <td className="py-2">
        {live ? (
          <div className="flex gap-3 [&_button]:whitespace-nowrap">
            {grant.scope === REVIEW_SCOPE && ways.mail ? (
              <SendButton
                label={t({ id: "share_links.resend", message: "Resend" })}
                path={`/api/v1/workspaces/${workspace.id}/portal/grants/${grant.id}/resend`}
                onDone={onChanged}
              />
            ) : null}
            {grant.scope === REVIEW_SCOPE && show ? (
              <Button onPress={() => show({ id: grant.portal_contact_id, name: grant.contact_email })}>
                <Trans id="share_links.handed.show_new">Show a new link</Trans>
              </Button>
            ) : null}
            <Button onPress={onRevoke}>
              <Trans id="share_links.revoke">Revoke</Trans>
            </Button>
          </div>
        ) : null}
      </td>
    </tr>
  );
}

function Contacts(props: { workspace: Workspace; load: Reads["contacts"]; ways: Ways; onSent: () => void }) {
  const { workspace, ways, onSent } = props;
  const { t } = useLingui();
  const { state, reload } = props.load;
  return (
    <Listed state={state} reload={reload} shape="table">
      {(contacts) =>
        contacts.length === 0 ? (
          <EmptyState kind="first-use" title={<Trans id="share_links.contacts_empty">No contacts yet</Trans>}>
            <Trans id="share_links.contacts_empty_body">
              Add the person who reviews your posts to send them a link.
            </Trans>
          </EmptyState>
        ) : (
          <div className="relative">
            <table
              aria-label={t({ id: "share_links.contacts", message: "Contacts" })}
              className="w-full text-start"
            >
              <tbody>
                {contacts.map((contact) => (
                  <ContactRow
                    key={contact.id}
                    contact={contact}
                    workspace={workspace}
                    ways={ways}
                    onSent={onSent}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )
      }
    </Listed>
  );
}

function GrantTable({
  grants,
  workspace,
  ways,
  onChanged,
  onRevoke,
}: {
  grants: Grant[];
  workspace: Workspace;
  ways: Ways;
  onChanged: () => void;
  onRevoke: (grant: Grant) => void;
}) {
  const { t } = useLingui();
  const label = t({ id: "share_links.links", message: "Review links" });
  return (
    // biome-ignore lint/a11y/useSemanticElements: a region with a tab stop, so a keyboard can scroll a wide table
    <div
      role="region"
      aria-label={label}
      data-testid="review-links-scroll"
      className="relative overflow-x-auto"
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroll container must be focusable to scroll by keyboard
      tabIndex={0}
    >
      <table aria-label={label} className="w-full text-start">
        <thead>
          <tr>
            <th className="pe-5 text-start">
              <Trans id="share_links.col_contact">Contact</Trans>
            </th>
            <th className="pe-5 text-start">
              <Trans id="share_links.col_status">Status</Trans>
            </th>
            <th className="pe-5 text-start">
              <Trans id="share_links.col_expires">Expires</Trans>
            </th>
            <th className="sr-only">
              <Trans id="share_links.col_actions">Actions</Trans>
            </th>
          </tr>
        </thead>
        <tbody>
          {grants.map((grant) => (
            <GrantRow
              key={grant.id}
              grant={grant}
              workspace={workspace}
              ways={ways}
              onChanged={onChanged}
              onRevoke={() => onRevoke(grant)}
            />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function LoadMore({ path, onRead }: { path: string; onRead: (page: GrantPage) => void }) {
  const more = useChange(async () => onRead(await readPage(grantPage, path)));
  return (
    <div ref={keepPlace} className="flex flex-col gap-3">
      {more.failure ? <ErrorPanel focusOnMount error={more.failure} {...changeCopy(more.failure)} /> : null}
      <div>
        <Button
          busy={more.pending}
          aria-disabled={more.pending || !more.online}
          onPress={() => void more.run()}
        >
          <Trans id="share_links.load_more">Load more</Trans>
        </Button>
      </div>
    </div>
  );
}

function Grants({
  workspace,
  load,
  ways,
  onChanged,
  onRevoke,
}: {
  workspace: Workspace;
  load: Reads["grants"];
  ways: Ways;
  onChanged: () => void;
  onRevoke: (grant: Grant) => void;
}) {
  const path = grantsPath(workspace.id);
  const { state, reload } = load;
  // Pages read after the first belong to the answer they followed: a reload of the first page drops them.
  const [later, setLater] = useState<{ after: unknown; rows: Grant[]; cursor: string | null } | null>(null);
  const extra = later?.after === state ? later : null;
  return (
    <Listed state={state} reload={reload} shape="table">
      {(first) => {
        const grants = [...first.data, ...(extra?.rows ?? [])];
        const cursor = extra ? extra.cursor : first.meta.next_cursor;
        if (grants.length === 0)
          return (
            <EmptyState kind="first-use" title={<Trans id="share_links.grants_empty">No links sent</Trans>}>
              <Trans id="share_links.grants_empty_body">A link you send appears here with its status.</Trans>
            </EmptyState>
          );
        return (
          <>
            <GrantTable
              grants={grants}
              workspace={workspace}
              ways={ways}
              onChanged={onChanged}
              onRevoke={onRevoke}
            />
            {cursor === null ? null : (
              <LoadMore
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

// The three lists of the page are read here, so the page can hold one placeholder until all of them have answered.
const grantsPath = (ws: string) => `/api/v1/workspaces/${ws}/portal/grants?limit=${GRANT_PAGE}`;
function useReads(ws: string, stamp: number, allowed: boolean) {
  const contacts = useLoad(
    contactsSchema,
    `/api/v1/workspaces/${ws}/portal/contacts?limit=100`,
    stamp,
    allowed ? requestPages : unasked,
  );
  const grants = useLoad(grantPage, grantsPath(ws), stamp, allowed ? readPage : unasked);
  const handed = useLoad(
    handedSchema,
    `/api/v1/workspaces/${ws}/portal/handed-links`,
    stamp,
    allowed ? request : unasked,
  );
  return { contacts, grants, handed };
}
type Reads = ReturnType<typeof useReads>;

// The switch for an Owner; anyone else on a server with no mail is told what would let a link be sent.
function Copying({
  workspace,
  load,
  mail,
  onChanged,
}: {
  workspace: Workspace;
  load: Reads["handed"];
  mail: boolean;
  onChanged: () => void;
}) {
  const owner = useCan(workspace.id, "workspace.danger");
  if (load.state.status !== "done") return null;
  const { enabled } = load.state.data;
  return (
    <>
      {owner ? <HandedSwitch workspace={workspace} enabled={enabled} onChanged={onChanged} /> : null}
      {!mail && !enabled ? (
        <p>
          <Trans id="share_links.handed.no_mail">
            This server sends no mail. An Owner can turn on "The team may copy approval links and send them".
          </Trans>
        </p>
      ) : null}
    </>
  );
}

function RevokeLink({
  workspace,
  grant,
  onClose,
  onRevoked,
  onDone,
}: {
  workspace: Workspace;
  /** The link asked about; null while none is. */
  grant: Grant | null;
  onClose: () => void;
  onRevoked: () => void;
  onDone: () => void;
}) {
  const email = grant?.contact_email ?? "";
  const run = async () => {
    await request(made, `/api/v1/workspaces/${workspace.id}/portal/grants/${grant?.id}/revoke`, {
      method: "POST",
    });
    onRevoked();
  };
  return (
    <ConfirmChange
      title={
        <Trans id="share_links.revoke_title">
          Revoke the link for <DirText dir="ltr">{email}</DirText>?
        </Trans>
      }
      label={<Trans id="share_links.revoke">Revoke</Trans>}
      isOpen={grant !== null}
      onClose={onClose}
      run={run}
      onDone={onDone}
    >
      <Trans id="share_links.revoke_body">The link stops working at once. You can send a new one.</Trans>
    </ConfirmChange>
  );
}

// What the rows may offer on this server and in this workspace, and the contact a link is being shown for.
function useWays(handed: Reads["handed"]) {
  const mode = useInstanceMode();
  const [showing, setShowing] = useState<LinkTarget | null>(null);
  const copying = handed.state.status === "done" && handed.state.data.enabled;
  const ways: Ways = { mail: mode.mail, show: copying ? setShowing : null };
  return { mode, ways, showing, setShowing };
}

// The contacts and the review links sent to them.
function Review(props: {
  workspace: Workspace;
  reads: Reads;
  mail: boolean;
  ways: Ways;
  onChanged: () => void;
  onRevoke: (grant: Grant) => void;
}) {
  const { workspace, reads, ways, onChanged } = props;
  return (
    <>
      <Copying workspace={workspace} load={reads.handed} mail={props.mail} onChanged={onChanged} />
      <Contacts workspace={workspace} load={reads.contacts} ways={ways} onSent={onChanged} />
      <h2 className="font-heading text-xl">
        <Trans id="share_links.links">Review links</Trans>
      </h2>
      <Grants
        workspace={workspace}
        load={reads.grants}
        ways={ways}
        onChanged={onChanged}
        onRevoke={props.onRevoke}
      />
    </>
  );
}

// The reads the page waits for: only those of the blocks the person may see.
function statusesOf(portal: boolean, reads: Reads, shared: boolean, links: ClientLinksState): string[] {
  const review = [reads.contacts, reads.grants, reads.handed].map((read) => read.state.status);
  const client = [links.load.state.status, links.namesEnded ? "ended" : "loading"];
  return [...(portal ? review : []), ...(shared ? client : [])];
}

function ShareLinks({ workspace }: { workspace: Workspace }) {
  const [stamp, setStamp] = useState(0);
  const [revoking, setRevoking] = useState<Grant | null>(null);
  const heading = useHeadingFocus();
  const portal = useCan(workspace.id, "portal.manage");
  const shared = useCan(workspace.id, "share.manage");
  const reads = useReads(workspace.id, stamp, portal);
  const links = useClientLinks(workspace.id, shared);
  const { mode, ways, showing, setShowing } = useWays(reads.handed);
  const settled = useFirstSettled([
    mode.waiting ? "loading" : "ended",
    ...statusesOf(portal, reads, shared, links),
  ]);
  const retry = () => {
    for (const read of [reads.contacts, reads.grants, reads.handed, links.load]) read.reload();
  };
  const refresh = () => setStamp((now) => now + 1);
  return (
    <section className="flex flex-col gap-5">
      <h1 ref={heading.ref} tabIndex={-1} className="font-heading text-2xl outline-none">
        <Trans id="share_links.title">Share links</Trans>
      </h1>
      {portal ? (
        <div>
          <AddContact workspace={workspace} onAdded={refresh} />
        </div>
      ) : null}
      {settled ? (
        <>
          {portal ? (
            <Review
              workspace={workspace}
              reads={reads}
              mail={mode.mail}
              ways={ways}
              onChanged={refresh}
              onRevoke={setRevoking}
            />
          ) : null}
          {shared ? <ClientLinks workspace={workspace} links={links} onHeading={heading.move} /> : null}
        </>
      ) : (
        <LoadingStatus
          shape="table"
          label={<Trans id="system.loading">Loading</Trans>}
          retry={retry}
          reserve="min-h-[40rem]"
        />
      )}
      <RevokeLink
        workspace={workspace}
        grant={revoking}
        onClose={() => setRevoking(null)}
        onRevoked={refresh}
        onDone={heading.move}
      />
      <HandedLinkDialog
        workspace={workspace}
        target={showing}
        copyFor={linkCopy}
        onMade={refresh}
        onClose={() => setShowing(null)}
      />
    </section>
  );
}

export function ShareLinksPage() {
  const { ws } = useParams();
  const data = useShellData();
  const allowed = useCanOpenShareLinks(ws ?? "");
  if ("error" in data) return null;
  const workspace = data.workspaces.find((candidate) => candidate.id === ws);
  if (!workspace || workspace.organization_type === "personal" || !allowed) return <NotFoundPage />;
  return <ShareLinks workspace={workspace} />;
}
