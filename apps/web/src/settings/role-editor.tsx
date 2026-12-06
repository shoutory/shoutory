import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { ADMIN_LACKS, PERMISSIONS } from "@shoutory/core/authz";
import { useState } from "react";
import { Checkbox, CheckboxGroup, Form, Label } from "react-aria-components";
import { z } from "zod";
import { SubmitButton } from "../auth/auth-frame";
import { useStepUp } from "../auth/step-up";
import { type ApiError, request } from "../http/client";
import type { Workspace } from "../shell/shell-data";
import { Box } from "../ui/box";
import { Dialog } from "../ui/dialog";
import { ErrorPanel } from "../ui/error-panel";
import { TextField } from "../ui/text-field";
import { changeCopy, useChange } from "./member-actions";

const MAX_NAME = 128;

// The areas of the checklist. A code the Owner alone holds is never offered; the server refuses it too.
const AREAS: { id: string; title: MessageDescriptor; codes: readonly string[] }[] = [
  {
    id: "posts",
    title: msg({ id: "roles.area.posts", message: "Posts and approvals" }),
    codes: ["posts.view", "posts.edit", "approval.decide", "publish.resolve"],
  },
  {
    id: "channels",
    title: msg({ id: "roles.area.channels", message: "Channels" }),
    codes: ["channels.view", "channels.manage"],
  },
  {
    id: "library",
    title: msg({ id: "roles.area.library", message: "Library" }),
    codes: ["library.view", "library.edit"],
  },
  {
    id: "inbox",
    title: msg({ id: "roles.area.inbox", message: "Inbox" }),
    codes: ["inbox.view", "inbox.act"],
  },
  {
    id: "analytics",
    title: msg({ id: "roles.area.analytics", message: "Analytics" }),
    codes: ["analytics.view"],
  },
  {
    id: "developers",
    title: msg({ id: "roles.area.developers", message: "Developers" }),
    codes: ["developers.manage"],
  },
  {
    id: "workspace",
    title: msg({ id: "roles.area.workspace", message: "Workspace and clients" }),
    codes: ["settings.manage", "audit.read", "portal.manage", "share.manage"],
  },
];

const CODE_NAMES: Record<string, MessageDescriptor> = {
  "posts.view": msg({ id: "roles.code.posts.view", message: "View posts" }),
  "posts.edit": msg({ id: "roles.code.posts.edit", message: "Write and schedule posts" }),
  "approval.decide": msg({ id: "roles.code.approval.decide", message: "Approve or request changes" }),
  "publish.resolve": msg({ id: "roles.code.publish.resolve", message: "Resolve posts that need a check" }),
  "channels.view": msg({ id: "roles.code.channels.view", message: "View channels" }),
  "channels.manage": msg({ id: "roles.code.channels.manage", message: "Connect and disconnect channels" }),
  "library.view": msg({ id: "roles.code.library.view", message: "View the library" }),
  "library.edit": msg({ id: "roles.code.library.edit", message: "Edit the library" }),
  "inbox.view": msg({ id: "roles.code.inbox.view", message: "View the inbox" }),
  "inbox.act": msg({ id: "roles.code.inbox.act", message: "Reply in the inbox" }),
  "analytics.view": msg({ id: "roles.code.analytics.view", message: "View analytics" }),
  "developers.manage": msg({
    id: "roles.code.developers.manage",
    message: "Manage API keys, webhooks and MCP clients",
  }),
  "settings.manage": msg({
    id: "roles.code.settings.manage",
    message: "Manage settings, members and approval policy",
  }),
  "audit.read": msg({ id: "roles.code.audit.read", message: "Read the audit log" }),
  "portal.manage": msg({
    id: "roles.code.portal.manage",
    message: "Manage client portal contacts and access",
  }),
  "share.manage": msg({ id: "roles.code.share.manage", message: "Create and revoke share links" }),
};

const OFFERED = new Set<string>(PERMISSIONS.filter((code) => !ADMIN_LACKS.includes(code)));
const VIEW_OF = (code: string): string => `${code.split(".")[0]}.view`;
const hasView = (code: string): boolean => AREAS.some((area) => area.codes.includes(VIEW_OF(code)));

/** Every role holds posts.view, and any other code of an area needs that area's view code, as the server checks. */
function withViews(codes: readonly string[]): string[] {
  const wanted = new Set(codes.filter((code) => OFFERED.has(code)));
  wanted.add("posts.view");
  for (const code of [...wanted]) if (hasView(code)) wanted.add(VIEW_OF(code));
  return PERMISSIONS.filter((code) => wanted.has(code));
}

export type Draft =
  | { mode: "create"; name: string; codes: string[]; leftOut: boolean }
  | { mode: "edit"; id: string; name: string; codes: string[] };

/** A new role that starts from the codes of another: only those the person holds and may give. */
export function cloneOf(name: string, codes: readonly string[], held: readonly string[]): Draft {
  const given = codes.filter((code) => OFFERED.has(code) && held.includes(code));
  return { mode: "create", name, codes: withViews(given), leftOut: given.length < codes.length };
}

export const blankDraft = (): Draft => ({ mode: "create", name: "", codes: ["posts.view"], leftOut: false });

const saved = z.object({ id: z.string(), name: z.string(), permissions: z.array(z.string()) });

function saveCopy(error: ApiError) {
  if (error.details?.reason === "name_taken")
    return {
      what: <Trans id="roles.name_taken.what">That name is already used</Trans>,
      meaning: (
        <Trans id="roles.name_taken.meaning">
          Another role in this workspace has that name. Choose a different one. Nothing was changed.
        </Trans>
      ),
    };
  if (error.details?.reason === "role_cap")
    return {
      what: <Trans id="roles.cap.what">We could not save the role</Trans>,
      meaning: (
        <Trans id="roles.cap.meaning">
          This workspace already has 50 custom roles, the most it can hold. Archive one first. Nothing was
          changed.
        </Trans>
      ),
    };
  return changeCopy(error);
}

function AreaChecks({
  area,
  codes,
  held,
  onChange,
}: {
  area: (typeof AREAS)[number];
  codes: readonly string[];
  held: readonly string[];
  onChange: (area: readonly string[], next: string[]) => void;
}) {
  const { i18n } = useLingui();
  const view = area.codes.find((code) => code.endsWith(".view"));
  const dependants = area.codes.filter((code) => code !== view && codes.includes(code));
  return (
    <CheckboxGroup
      value={codes.filter((code) => area.codes.includes(code))}
      onChange={(next) => onChange(area.codes, next)}
      className="flex flex-col gap-1"
    >
      <Label className="text-sm font-medium">{i18n._(area.title)}</Label>
      {area.codes.map((code) => (
        <CodeBox
          key={code}
          code={code}
          lacking={!held.includes(code)}
          // The view code stays on while anything else of the area is on, and posts.view always.
          lock={code === "posts.view" ? "every" : code === view && dependants.length > 0 ? "area" : undefined}
        />
      ))}
    </CheckboxGroup>
  );
}

function LockReason({ lacking, lock }: { lacking: boolean; lock: "every" | "area" | undefined }) {
  if (lacking)
    return <Trans id="roles.code.not_held">You do not hold this permission, so you cannot give it.</Trans>;
  if (lock === "every") return <Trans id="roles.code.every_role">Every role holds this permission.</Trans>;
  return <Trans id="roles.code.needed">The other permissions of this area need it.</Trans>;
}

// A box that cannot change says why in words next to it, tied to the box for a screen reader.
function CodeBox({
  code,
  lacking,
  lock,
}: {
  code: string;
  lacking: boolean;
  lock: "every" | "area" | undefined;
}) {
  const { i18n } = useLingui();
  const fixed = lacking || lock !== undefined;
  const whyId = `role-code-${code}-why`;
  return (
    <Checkbox
      value={code}
      isReadOnly={fixed}
      data-testid={`role-code-${code}`}
      {...(fixed ? { "aria-describedby": whyId } : {})}
      className="group flex min-h-6 pointer-coarse:min-h-11 items-center gap-3 outline-none"
    >
      <Box />
      <span>
        {i18n._(CODE_NAMES[code] ?? msg({ id: "roles.code.unknown", message: "Permission" }))}
        {fixed ? (
          <span id={whyId} className="block text-sm text-text-muted">
            <LockReason lacking={lacking} lock={lock} />
          </span>
        ) : null}
      </span>
    </Checkbox>
  );
}

function EditorForm({
  workspace,
  draft,
  onSaved,
}: {
  workspace: Workspace;
  draft: Draft;
  onSaved: () => void;
}) {
  const { t } = useLingui();
  const stepUp = useStepUp();
  const [name, setName] = useState(draft.name);
  const [codes, setCodes] = useState(draft.codes);
  const [invalid, setInvalid] = useState(false);
  const save = useChange(async () => {
    const base = `/api/v1/workspaces/${workspace.id}/roles`;
    const body = { name: name.trim(), permissions: codes };
    await stepUp(() =>
      draft.mode === "edit"
        ? request(saved, `${base}/${draft.id}`, { method: "PATCH", body })
        : request(saved, base, { method: "POST", body }),
    );
    onSaved();
  });
  const change = (area: readonly string[], next: string[]) =>
    setCodes(withViews([...codes.filter((code) => !area.includes(code)), ...next]));
  return (
    <Form
      validationBehavior="aria"
      onSubmit={(event) => {
        event.preventDefault();
        const bad = name.trim() === "";
        setInvalid(bad);
        if (!bad) void save.run();
      }}
      className="flex flex-col gap-5"
    >
      <TextField
        label={t({ id: "roles.name", message: "Role name" })}
        name="name"
        testId="role-name"
        maxLength={MAX_NAME}
        value={name}
        onChange={(value) => {
          setName(value);
          setInvalid(false);
        }}
        {...(invalid
          ? { errorMessage: t({ id: "roles.name_bad", message: "Enter a name for the role." }) }
          : {})}
      />
      {draft.mode === "create" && draft.leftOut ? (
        <p role="note" className="text-sm text-text-muted">
          <Trans id="roles.left_out">
            Permissions you do not hold, or that only the Owner holds, were left out of this copy.
          </Trans>
        </p>
      ) : null}
      {AREAS.map((area) => (
        <AreaChecks key={area.id} area={area} codes={codes} held={workspace.permissions} onChange={change} />
      ))}
      {save.failure ? <ErrorPanel focusOnMount error={save.failure} {...saveCopy(save.failure)} /> : null}
      <SubmitButton testId="role-submit" pending={save.pending} online={save.online}>
        {draft.mode === "edit" ? (
          <Trans id="roles.save">Save role</Trans>
        ) : (
          <Trans id="roles.create">Create role</Trans>
        )}
      </SubmitButton>
    </Form>
  );
}

export function RoleEditor({
  workspace,
  draft,
  onClose,
  onSaved,
}: {
  workspace: Workspace;
  draft: Draft | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  return (
    <Dialog
      title={
        draft?.mode === "edit" ? (
          <Trans id="roles.edit_title">Edit role</Trans>
        ) : (
          <Trans id="roles.new_title">New role</Trans>
        )
      }
      isOpen={draft !== null}
      onOpenChange={(open) => !open && onClose()}
    >
      {draft ? (
        <EditorForm
          key={draft.mode === "edit" ? draft.id : "new"}
          workspace={workspace}
          draft={draft}
          onSaved={() => {
            onClose();
            onSaved();
          }}
        />
      ) : null}
    </Dialog>
  );
}
