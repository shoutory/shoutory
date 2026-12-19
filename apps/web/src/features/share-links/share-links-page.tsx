import { Trans, useLingui } from "@lingui/react/macro";
import { useRef, useState } from "react";
import { Form } from "react-aria-components";
import { useParams } from "react-router";
import { type ZodType, z } from "zod";
import { readZone } from "../../account/prefs";
import { useLoad } from "../../account/use-load";
import { SubmitButton } from "../../auth/auth-frame";
import { type ApiError, request, requestPages } from "../../http/client";
import { NotFoundPage } from "../../pages/system-pages";
import {
  ConfirmChange,
  changeCopy,
  Listed,
  useChange,
  useHeadingFocus,
  useSubmissionKey,
} from "../../settings/member-actions";
import { useCan, useShellData, type Workspace } from "../../shell/shell-data";
import { Button } from "../../ui/button";
import { Dialog } from "../../ui/dialog";
import { DirText } from "../../ui/dir-text";
import { EmptyState } from "../../ui/empty-state";
import { ErrorPanel } from "../../ui/error-panel";
import { LoadingStatus, useFirstSettled } from "../../ui/loading-status";
import { LocalizedDateTime } from "../../ui/localized";
import { Select } from "../../ui/select";
import { TextField } from "../../ui/text-field";
import { ClientLinks, useClientLinks } from "./client-links";

const workspaceLocale = z.object({ portal_default_locale: z.enum(["en", "ar"]) });
const MAX_EMAIL = 254;
const MAX_NAME = 200;
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const REVIEW_SCOPE = "workspace_review_scope";

const contactsSchema = z.array(
  z.object({ id: z.string(), email: z.string(), display_name: z.string().nullable(), status: z.string() }),
);
const grantsSchema = z.array(
  z.object({
    id: z.string(),
    contact_email: z.string(),
    scope: z.string(),
    expires_at: z.iso.datetime({ offset: true }),
    revoked_at: z.iso.datetime({ offset: true }).nullable(),
    token_consumed_at: z.iso.datetime({ offset: true }).nullable(),
  }),
);
const grantPage = z.object({ data: grantsSchema, meta: z.object({ next_cursor: z.string().nullable() }) });
const made = z.object({ id: z.string() });
type Contact = z.infer<typeof contactsSchema>[number];
type Grant = z.infer<typeof grantsSchema>[number];
type GrantPage = z.infer<typeof grantPage>;

// The list is read one page at a time, newest first; a long one is never fetched whole.
const GRANT_PAGE = 50;
const readPage = (schema: ZodType<GrantPage>, path: string) => request(schema, path, { envelope: false });

function linkCopy(error: ApiError) {
  if (error.details?.reason === "contact_exists")
    return {
      what: <Trans id="share_links.exists.what">That contact already exists</Trans>,
      meaning: <Trans id="share_links.exists.meaning">Send a link to the existing contact instead.</Trans>,
    };
  if (error.details?.reason === "contact_cap")
    return {
      what: <Trans id="share_links.cap.what">We could not add the contact</Trans>,
      meaning: (
        <Trans id="share_links.cap.meaning">
          This workspace already has the most contacts it can hold. Nothing was changed.
        </Trans>
      ),
    };
  if (error.code === "too_many_requests")
    return {
      what: <Trans id="share_links.limit.what">Too many links sent</Trans>,
      meaning: <Trans id="share_links.limit.meaning">Wait a while, then try again. Nothing was sent.</Trans>,
    };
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

function ContactRow({
  contact,
  workspace,
  onSent,
}: {
  contact: Contact;
  workspace: Workspace;
  onSent: () => void;
}) {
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
  return (
    <tr>
      <td className="py-2 pe-5 wrap-anywhere">
        {contact.display_name ? (
          <div>
            <DirText>{contact.display_name}</DirText>
          </div>
        ) : null}
        <DirText dir="ltr">{contact.email}</DirText>
      </td>
      <td className="py-2">
        <Button
          busy={issue.pending}
          aria-disabled={issue.pending || !issue.online}
          onPress={() => void issue.run()}
        >
          {t({ id: "share_links.send", message: "Send a link" })}
        </Button>
        {issue.failure ? (
          <ErrorPanel focusOnMount error={issue.failure} {...linkCopy(issue.failure)} />
        ) : null}
      </td>
    </tr>
  );
}

function statusOf(grant: Grant): "revoked" | "expired" | "opened" | "unused" {
  if (grant.revoked_at !== null) return "revoked";
  if (new Date(grant.expires_at).getTime() < Date.now()) return "expired";
  return grant.token_consumed_at === null ? "unused" : "opened";
}

function GrantStatus({ grant }: { grant: Grant }) {
  const status = statusOf(grant);
  if (status === "revoked") return <Trans id="share_links.status.revoked">Revoked</Trans>;
  if (status === "expired") return <Trans id="share_links.status.expired">Expired</Trans>;
  if (status === "opened") return <Trans id="share_links.status.opened">Opened</Trans>;
  return <Trans id="share_links.status.unused">Not opened</Trans>;
}

function GrantRow({
  grant,
  workspace,
  onChanged,
  onRevoke,
}: {
  grant: Grant;
  workspace: Workspace;
  onChanged: () => void;
  onRevoke: () => void;
}) {
  const { t } = useLingui();
  const live = ["unused", "opened"].includes(statusOf(grant));
  return (
    <tr data-testid="grant-row">
      <td className="py-2 pe-5 wrap-anywhere">
        <DirText dir="ltr">{grant.contact_email}</DirText>
      </td>
      <td className="py-2 pe-5">
        <GrantStatus grant={grant} />
      </td>
      <td className="py-2 pe-5">
        <LocalizedDateTime value={new Date(grant.expires_at)} timeZone={readZone()} />
      </td>
      <td className="py-2">
        {live ? (
          <div className="flex flex-wrap gap-3">
            {grant.scope === REVIEW_SCOPE ? (
              <SendButton
                label={t({ id: "share_links.resend", message: "Resend" })}
                path={`/api/v1/workspaces/${workspace.id}/portal/grants/${grant.id}/resend`}
                onDone={onChanged}
              />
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

function Contacts(props: { workspace: Workspace; load: Reads["contacts"]; onSent: () => void }) {
  const { workspace, onSent } = props;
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
          <div className="relative overflow-x-auto">
            <table
              aria-label={t({ id: "share_links.contacts", message: "Contacts" })}
              className="w-full text-start"
            >
              <tbody>
                {contacts.map((contact) => (
                  <ContactRow key={contact.id} contact={contact} workspace={workspace} onSent={onSent} />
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
  onChanged,
  onRevoke,
}: {
  grants: Grant[];
  workspace: Workspace;
  onChanged: () => void;
  onRevoke: (grant: Grant) => void;
}) {
  const { t } = useLingui();
  return (
    <div className="relative overflow-x-auto">
      <table
        aria-label={t({ id: "share_links.links", message: "Review links" })}
        className="w-full text-start"
      >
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
    <div className="flex flex-col gap-3">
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
  onChanged,
  onRevoke,
}: {
  workspace: Workspace;
  load: Reads["grants"];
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
            <GrantTable grants={grants} workspace={workspace} onChanged={onChanged} onRevoke={onRevoke} />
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
function useReads(ws: string, stamp: number) {
  const contacts = useLoad(
    contactsSchema,
    `/api/v1/workspaces/${ws}/portal/contacts?limit=100`,
    stamp,
    requestPages,
  );
  const grants = useLoad(grantPage, grantsPath(ws), stamp, readPage);
  return { contacts, grants };
}
type Reads = ReturnType<typeof useReads>;

function ShareLinks({ workspace }: { workspace: Workspace }) {
  const [stamp, setStamp] = useState(0);
  const [revoking, setRevoking] = useState<Grant | null>(null);
  const heading = useHeadingFocus();
  const reads = useReads(workspace.id, stamp);
  const links = useClientLinks(workspace.id);
  const settled = useFirstSettled([
    reads.contacts.state.status,
    reads.grants.state.status,
    links.load.state.status,
    links.namesEnded ? "ended" : "loading",
  ]);
  const retry = () => {
    for (const read of [reads.contacts, reads.grants, links.load]) read.reload();
  };
  const refresh = () => setStamp((now) => now + 1);
  const run = async () => {
    await request(made, `/api/v1/workspaces/${workspace.id}/portal/grants/${revoking?.id}/revoke`, {
      method: "POST",
    });
    refresh();
  };
  const email = revoking?.contact_email ?? "";
  return (
    <section className="flex flex-col gap-5">
      <h1 ref={heading.ref} tabIndex={-1} className="font-heading text-2xl outline-none">
        <Trans id="share_links.title">Share links</Trans>
      </h1>
      <div>
        <AddContact workspace={workspace} onAdded={refresh} />
      </div>
      {settled ? (
        <>
          <Contacts workspace={workspace} load={reads.contacts} onSent={refresh} />
          <h2 className="font-heading text-xl">
            <Trans id="share_links.links">Review links</Trans>
          </h2>
          <Grants workspace={workspace} load={reads.grants} onChanged={refresh} onRevoke={setRevoking} />
          <ClientLinks workspace={workspace} links={links} onHeading={heading.move} />
        </>
      ) : (
        <LoadingStatus
          shape="table"
          label={<Trans id="system.loading">Loading</Trans>}
          retry={retry}
          reserve="min-h-[40rem]"
        />
      )}
      <ConfirmChange
        title={
          <Trans id="share_links.revoke_title">
            Revoke the link sent to <DirText dir="ltr">{email}</DirText>?
          </Trans>
        }
        label={<Trans id="share_links.revoke">Revoke</Trans>}
        isOpen={revoking !== null}
        onClose={() => setRevoking(null)}
        run={run}
        onDone={heading.move}
      >
        <Trans id="share_links.revoke_body">The link stops working at once. You can send a new one.</Trans>
      </ConfirmChange>
    </section>
  );
}

export function ShareLinksPage() {
  const { ws } = useParams();
  const data = useShellData();
  const allowed = useCan(ws ?? "", "settings.manage");
  if ("error" in data) return null;
  const workspace = data.workspaces.find((candidate) => candidate.id === ws);
  if (!workspace || workspace.organization_type === "personal" || !allowed) return <NotFoundPage />;
  return <ShareLinks workspace={workspace} />;
}
