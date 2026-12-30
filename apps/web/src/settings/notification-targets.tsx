import { Trans, useLingui } from "@lingui/react/macro";
import { type FormEvent, type ReactNode, useState } from "react";
import { Checkbox, CheckboxGroup, Label } from "react-aria-components";
import { z } from "zod";
import { useLoad } from "../account/use-load";
import { useStepUp } from "../auth/step-up";
import { ImpactDialog } from "../features/labels/impact-dialog";
import { ApiError, request } from "../http/client";
import { useOnline } from "../shell/offline-banner";
import { useAiWriting } from "../shell/shell-data";
import { Box } from "../ui/box";
import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { ErrorPanel } from "../ui/error-panel";
import { LoadingStatus } from "../ui/loading-status";
import { LocalizedDateTime } from "../ui/localized";
import { Select } from "../ui/select";
import { TextField } from "../ui/text-field";
import { GROUPS, type Group, offered, type Preferences, TARGET_GROUPS } from "./notification-data";
import { useGroupNames } from "./notification-names";

// T-05, the part for Owners and Admins: the team chats of the workspace. The address of a chat is write-only: it is
// sealed on the server and nothing here can read it back. "Sent" shows only after the chat answered.
const targetSchema = z.object({
  id: z.string(),
  kind: z.string(),
  name: z.string(),
  event_groups: z.array(z.enum(GROUPS)),
  failing_since: z.string().nullable(),
  last_error_code: z.string().nullable(),
});
type Target = z.infer<typeof targetSchema>;
export const listSchema = z.array(targetSchema);
const savedSchema = z.object({ id: z.string() });
const testSchema = z.object({ ok: z.boolean(), cause: z.string().optional() });
const targetsPath = (workspace: string) => `/api/v1/workspaces/${workspace}/notification-targets`;

interface Fields {
  kind: string;
  name: string;
  url: string;
  token: string;
  chat: string;
  groups: Group[];
}
type Kinds = Preferences["target_kinds"];

function GroupChoices({
  workspace,
  value,
  onChange,
}: {
  workspace: string;
  value: Group[];
  onChange: (groups: Group[]) => void;
}) {
  const names = useGroupNames();
  // A group that is not offered has no box, and a target that already takes it keeps it.
  const aiWriting = useAiWriting(workspace);
  return (
    <CheckboxGroup
      value={value}
      onChange={(next) => onChange(next as Group[])}
      className="flex flex-col gap-2"
    >
      <Label className="text-sm font-medium">
        <Trans id="settings.notifications.target.groups">Events it receives</Trans>
      </Label>
      {TARGET_GROUPS.filter((group) => offered(group, aiWriting)).map((group) => (
        <Checkbox
          key={group}
          value={group}
          data-testid={`target-group-${group}`}
          className="group flex min-h-6 pointer-coarse:min-h-11 items-center gap-3 outline-none"
        >
          <Box />
          {names[group]}
        </Checkbox>
      ))}
    </CheckboxGroup>
  );
}

function SecretFields({ form, set }: { form: Fields; set: (change: Partial<Fields>) => void }) {
  const { t } = useLingui();
  if (form.kind === "telegram") {
    return (
      <>
        <TextField
          label={t({ id: "settings.notifications.target.token", message: "Bot token" })}
          testId="target-token"
          type="password"
          autoComplete="new-password"
          value={form.token}
          onChange={(token) => set({ token })}
          ltr
        />
        <TextField
          label={t({ id: "settings.notifications.target.chat", message: "Chat id or @channel" })}
          testId="target-chat"
          placeholder={t({ id: "settings.ph.chat", message: "@team_updates" })}
          value={form.chat}
          onChange={(chat) => set({ chat })}
          ltr
        />
      </>
    );
  }
  return (
    <TextField
      label={t({ id: "settings.notifications.target.url", message: "Webhook address (https)" })}
      testId="target-url"
      type="password"
      autoComplete="new-password"
      value={form.url}
      onChange={(url) => set({ url })}
      ltr
    />
  );
}

function bodyOf(form: Fields) {
  const secret =
    form.kind === "telegram" ? { token: form.token, chat_id: form.chat.trim() } : { url: form.url.trim() };
  return { kind: form.kind, name: form.name.trim(), event_groups: form.groups, ...secret };
}

// The one refusal covers a webhook address and a bot's two fields, so the form says it in the words of what it shows.
function refusedWords(kind: string) {
  if (kind === "telegram")
    return {
      what: (
        <Trans id="settings.notifications.target.refused.bot.what">
          This bot token or chat id cannot be used
        </Trans>
      ),
      meaning: (
        <Trans id="settings.notifications.target.refused.bot.meaning">
          Copy the whole bot token again, and check the chat id or @channel.
        </Trans>
      ),
    };
  // The catalogue asks for any public address; a team chat takes only the one its own app gave.
  return {
    what: <Trans id="settings.notifications.target.refused.what">This address is not allowed</Trans>,
    meaning: (
      <Trans id="settings.notifications.target.refused.meaning">
        Use the address your team chat gave you for this kind. Other hosts and private addresses are refused.
      </Trans>
    ),
  };
}

function SaveFailure({ error, kind }: { error: ApiError; kind: string }) {
  const words =
    error.details?.reason === "address_not_allowed"
      ? refusedWords(kind)
      : {
          what: (
            <Trans id="settings.notifications.target.save_failed.what">We could not save the target</Trans>
          ),
          meaning: undefined,
        };
  return <ErrorPanel focusOnMount error={error} {...words} />;
}

function useTargetForm(workspace: string, kinds: Kinds, existing: Target | undefined, onSaved: () => void) {
  const online = useOnline();
  const stepUp = useStepUp();
  const [form, setForm] = useState<Fields>({
    kind: existing?.kind ?? kinds[0]?.kind ?? "",
    name: existing?.name ?? "",
    url: "",
    token: "",
    chat: "",
    groups: existing?.event_groups ?? [],
  });
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ApiError | null>(null);
  const set = (change: Partial<Fields>) => setForm({ ...form, ...change });
  const secret = form.kind === "telegram" ? form.token !== "" && form.chat !== "" : form.url !== "";
  const missing = form.name.trim() === "" || form.groups.length === 0 || !secret;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !online || missing) return;
    setBusy(true);
    setFailure(null);
    try {
      await stepUp(() =>
        request(savedSchema, existing ? `${targetsPath(workspace)}/${existing.id}` : targetsPath(workspace), {
          method: existing ? "PUT" : "POST",
          body: bodyOf(form),
        }),
      );
      onSaved();
      return;
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setFailure(error);
    }
    setBusy(false);
  };
  return { form, set, busy, failure, missing, online, submit };
}

function TargetDialog({
  workspace,
  kinds,
  existing,
  onSaved,
  onClose,
}: {
  workspace: string;
  kinds: Kinds;
  existing: Target | undefined;
  onSaved: () => void;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const { form, set, busy, failure, missing, online, submit } = useTargetForm(
    workspace,
    kinds,
    existing,
    onSaved,
  );
  return (
    <Dialog
      isOpen
      locked={busy}
      onOpenChange={(open) => !open && onClose()}
      title={
        existing ? (
          <Trans id="settings.notifications.target.rotate.title">Replace the address</Trans>
        ) : (
          <Trans id="settings.notifications.target.add.title">Add a team chat target</Trans>
        )
      }
    >
      <form className="flex flex-col gap-4" onSubmit={submit} data-testid="target-form">
        {existing ? null : (
          <Select
            label={t({ id: "settings.notifications.target.kind_field", message: "Chat" })}
            testId="target-kind"
            value={form.kind}
            onChange={(kind) => set({ kind })}
            options={kinds.map((kind) => ({ value: kind.kind, label: kind.name }))}
          />
        )}
        <TextField
          label={t({ id: "settings.notifications.target.name", message: "Name" })}
          testId="target-name"
          value={form.name}
          onChange={(name) => set({ name })}
        />
        <SecretFields form={form} set={set} />
        <p className="text-sm text-text-muted">
          <Trans id="settings.notifications.target.secret_note">
            The address is stored sealed and is never shown again.
          </Trans>
        </p>
        <GroupChoices workspace={workspace} value={form.groups} onChange={(groups) => set({ groups })} />
        {failure === null ? null : <SaveFailure error={failure} kind={form.kind} />}
        <div className="flex flex-wrap justify-end gap-3">
          <Button onPress={onClose} aria-disabled={busy}>
            <Trans id="settings.notifications.target.cancel">Cancel</Trans>
          </Button>
          <Button
            type="submit"
            data-testid="target-save"
            busy={busy}
            aria-disabled={!online || busy || missing}
            {...(online
              ? {}
              : { reason: t({ id: "auth.offline", message: "You are offline. This needs the server." }) })}
          >
            <Trans id="settings.notifications.target.save">Save target</Trans>
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function CauseText({ cause }: { cause: string }) {
  const words: Record<string, ReactNode> = {
    blocked_address: (
      <Trans id="settings.notifications.target.cause.blocked_address">
        The address now points somewhere that is not allowed.
      </Trans>
    ),
    redirect_refused: (
      <Trans id="settings.notifications.target.cause.redirect_refused">
        The chat tried to send us somewhere else, which is refused.
      </Trans>
    ),
    timeout: <Trans id="settings.notifications.target.cause.timeout">The chat did not answer in time.</Trans>,
    size_exceeded: (
      <Trans id="settings.notifications.target.cause.size_exceeded">
        The chat answered with too much data.
      </Trans>
    ),
    upstream_error: (
      <Trans id="settings.notifications.target.cause.upstream_error">
        The chat reported a problem on its side.
      </Trans>
    ),
    upstream_rejected: (
      <Trans id="settings.notifications.target.cause.upstream_rejected">
        The chat refused the message. The address may have been removed or changed.
      </Trans>
    ),
  };
  return (
    words[cause] ?? (
      <Trans id="settings.notifications.target.cause.unreachable">The chat could not be reached.</Trans>
    )
  );
}

function useTest(workspace: string, id: string) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<z.infer<typeof testSchema> | null>(null);
  const [failure, setFailure] = useState<ApiError | null>(null);
  const run = async () => {
    if (busy) return;
    setBusy(true);
    setResult(null);
    setFailure(null);
    try {
      setResult(
        await request(testSchema, `${targetsPath(workspace)}/${id}/test`, { method: "POST", body: {} }),
      );
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setFailure(error);
    }
    setBusy(false);
  };
  return { busy, result, failure, run };
}

function TestOutcome({ test }: { test: ReturnType<typeof useTest> }) {
  const { result, failure } = test;
  return (
    <div role="status" aria-live="polite">
      {result?.ok === true ? (
        <p data-testid="target-test-ok">
          <Trans id="settings.notifications.target.test.ok">Sent. The chat answered.</Trans>
        </p>
      ) : null}
      {result?.ok === false ? (
        <div data-testid="target-test-failed" className="flex flex-col gap-1">
          <strong>
            <Trans id="settings.notifications.target.test.failed">The test message was not delivered</Trans>
          </strong>
          <p>
            <CauseText cause={result.cause ?? ""} />
          </p>
          <p>
            <Trans id="settings.notifications.target.test.action">
              Check the address, or replace it, and send the test again.
            </Trans>
          </p>
        </div>
      ) : null}
      {failure === null ? null : (
        <ErrorPanel
          error={failure}
          what={<Trans id="settings.notifications.target.test_error.what">We could not run the test</Trans>}
        />
      )}
    </div>
  );
}

function TargetRow({
  workspace,
  target,
  kinds,
  zone,
  onRotate,
  onRemove,
}: {
  workspace: string;
  target: Target;
  kinds: Kinds;
  zone: string;
  onRotate: () => void;
  onRemove: () => void;
}) {
  const online = useOnline();
  const names = useGroupNames();
  const test = useTest(workspace, target.id);
  const name = kinds.find((kind) => kind.kind === target.kind)?.name ?? "";
  const groups = target.event_groups.map((group) => names[group]).join(", ");
  return (
    <li className="flex flex-col gap-2 border-t border-border py-3" data-testid="target-row">
      <strong>
        <bdi>{target.name}</bdi>
      </strong>
      <span className="text-sm text-text-muted">
        <Trans id="settings.notifications.target.row.kind">Chat: {name}</Trans>
      </span>
      <span className="text-sm text-text-muted">
        <Trans id="settings.notifications.target.row.groups">Receives: {groups}</Trans>
      </span>
      {target.failing_since === null ? null : (
        <span className="text-sm text-danger" data-testid="target-failing">
          <Trans id="settings.notifications.target.row.failing">
            Failing since <LocalizedDateTime value={new Date(target.failing_since)} timeZone={zone} />. It is
            still tried.
          </Trans>
        </span>
      )}
      <div className="flex flex-wrap gap-3">
        <Button
          data-testid="target-test"
          busy={test.busy}
          aria-disabled={!online || test.busy}
          onPress={test.run}
        >
          <Trans id="settings.notifications.target.test">Send test message</Trans>
        </Button>
        <Button data-testid="target-rotate" onPress={onRotate}>
          <Trans id="settings.notifications.target.rotate">Replace address</Trans>
        </Button>
        <Button data-testid="target-remove" onPress={onRemove}>
          <Trans id="settings.notifications.target.remove">Remove</Trans>
        </Button>
      </div>
      <TestOutcome test={test} />
    </li>
  );
}

type Open = { mode: "add" } | { mode: "rotate"; target: Target } | { mode: "remove"; target: Target } | null;

function Targets({
  workspace,
  kinds,
  zone,
  targets,
  reload,
}: {
  workspace: string;
  kinds: Kinds;
  zone: string;
  targets: Target[];
  reload: () => void;
}) {
  const [open, setOpen] = useState<Open>(null);
  const done = () => {
    setOpen(null);
    reload();
  };
  return (
    <>
      {targets.length === 0 ? (
        <p data-testid="targets-empty" className="text-text-muted">
          <Trans id="settings.notifications.targets.empty">
            No team chat targets yet. Add one to send events to your team's chat.
          </Trans>
        </p>
      ) : (
        <ul className="flex flex-col" data-testid="targets-list">
          {targets.map((target) => (
            <TargetRow
              key={target.id}
              workspace={workspace}
              target={target}
              kinds={kinds}
              zone={zone}
              onRotate={() => setOpen({ mode: "rotate", target })}
              onRemove={() => setOpen({ mode: "remove", target })}
            />
          ))}
        </ul>
      )}
      <div>
        <Button data-testid="target-add" onPress={() => setOpen({ mode: "add" })}>
          <Trans id="settings.notifications.targets.add">Add target</Trans>
        </Button>
      </div>
      {open?.mode === "add" || open?.mode === "rotate" ? (
        <TargetDialog
          workspace={workspace}
          kinds={kinds}
          existing={open.mode === "rotate" ? open.target : undefined}
          onSaved={done}
          onClose={() => setOpen(null)}
        />
      ) : null}
      {open?.mode === "remove" ? (
        <RemoveDialog
          workspace={workspace}
          target={open.target}
          onDone={done}
          onClose={() => setOpen(null)}
        />
      ) : null}
    </>
  );
}

function RemoveDialog({
  workspace,
  target,
  onDone,
  onClose,
}: {
  workspace: string;
  target: Target;
  onDone: () => void;
  onClose: () => void;
}) {
  const name = target.name;
  return (
    <ImpactDialog
      title={<Trans id="settings.notifications.target.remove.title">Remove this target?</Trans>}
      impact={
        <Trans id="settings.notifications.target.remove.impact">
          {name} will no longer receive these events. Deliveries already sent stay sent.
        </Trans>
      }
      confirm={<Trans id="settings.notifications.target.remove.confirm">Remove target</Trans>}
      testId="target-remove-confirm"
      onClose={onClose}
      run={async () => {
        await request(z.object({ id: z.string() }), `${targetsPath(workspace)}/${target.id}`, {
          method: "DELETE",
        });
        onDone();
      }}
    />
  );
}

export function TargetsBlock({ workspace, kinds, zone }: { workspace: string; kinds: Kinds; zone: string }) {
  const loaded = useLoad(listSchema, targetsPath(workspace));
  const heading = (
    <h2 className="font-heading text-xl">
      <Trans id="settings.notifications.targets.title">Team chat</Trans>
    </h2>
  );
  if (loaded.state.status === "failed" && loaded.state.error.state === "forbidden") {
    return (
      <section className="flex flex-col gap-3" data-testid="targets-forbidden">
        {heading}
        <p className="text-text-muted">
          <Trans id="settings.notifications.targets.only_admins">Only Admins manage team chat targets</Trans>
        </p>
      </section>
    );
  }
  return (
    <section className="flex max-w-xl flex-col gap-4" data-testid="targets-block">
      {heading}
      {loaded.state.status === "failed" ? (
        <ErrorPanel
          error={loaded.state.error}
          what={
            <Trans id="settings.notifications.targets.load.what">
              We could not load the team chat targets
            </Trans>
          }
          onRetry={loaded.reload}
        />
      ) : null}
      {loaded.state.status === "loading" ? (
        <LoadingStatus
          shape="form"
          label={<Trans id="settings.notifications.targets.loading">Loading the team chat targets</Trans>}
          retry={loaded.reload}
          reserve="min-h-12"
        />
      ) : null}
      {loaded.state.status === "done" ? (
        <Targets
          workspace={workspace}
          kinds={kinds}
          zone={zone}
          targets={loaded.state.data}
          reload={loaded.reload}
        />
      ) : null}
    </section>
  );
}
