import { Trans, useLingui } from "@lingui/react/macro";
import { type Scope, scopesAddableBy } from "@shoutory/core/authz/scopes";
import { type ReactNode, useEffect, useState } from "react";
import { Checkbox, CheckboxGroup, Form, Label } from "react-aria-components";
import { SubmitButton } from "../../../auth/auth-frame";
import { useStepUp } from "../../../auth/step-up";
import type { ApiError } from "../../../http/client";
import { request } from "../../../http/client";
import { changeCopy, useChange } from "../../../settings/member-actions";
import type { Workspace } from "../../../shell/shell-data";
import { Box } from "../../../ui/box";
import { Button } from "../../../ui/button";
import { Dialog } from "../../../ui/dialog";
import { ErrorPanel } from "../../../ui/error-panel";
import { Select } from "../../../ui/select";
import { TextField } from "../../../ui/text-field";
import { WRITING_SCOPES } from "../writing-scopes";
import {
  createdSchema,
  createPath,
  DEFAULT_EXPIRY,
  EXPIRIES,
  type Expiry,
  expiryAt,
  SCOPE_GROUPS,
  SCOPE_NAMES,
} from "./api-keys-data";

const MAX_NAME = 100;
const MAX_REASON = 500;

function createCopy(error: ApiError): { what: ReactNode; meaning: ReactNode } {
  if (error.code === "step_up_required") {
    return {
      what: <Trans id="api_keys.create.not_confirmed.what">Your identity was not confirmed</Trans>,
      meaning: (
        <Trans id="api_keys.create.not_confirmed.meaning">
          No key was made. Press Create key again and confirm when asked.
        </Trans>
      ),
    };
  }
  if (error.code === "limit_reached") {
    return {
      what: <Trans id="api_keys.create.limit.what">We could not create the key</Trans>,
      meaning: (
        <Trans id="api_keys.create.limit.meaning">
          This organization already has 50 active keys, the most it can hold. Revoke one first. No key was
          made.
        </Trans>
      ),
    };
  }
  if (error.state === "not_found") {
    return {
      what: <Trans id="api_keys.create.refused.what">We could not create the key</Trans>,
      meaning: (
        <Trans id="api_keys.create.refused.meaning">
          Your role may not allow one of the choices, or may have changed. No key was made.
        </Trans>
      ),
    };
  }
  return changeCopy(error);
}

function DailyLimitNote({ scopes }: { scopes: readonly string[] }) {
  if (!scopes.some((scope) => WRITING_SCOPES.has(scope))) return null;
  return (
    <p className="text-sm text-text-muted" data-testid="key-limit">
      <Trans id="agents.policy.key_limit">
        A new key may publish up to 3 posts a day on its own. An Owner or an Admin can change that under
        Agents.
      </Trans>
    </p>
  );
}

function ScopeChoices({
  role,
  value,
  onChange,
}: {
  role: string;
  value: Scope[];
  onChange: (scopes: Scope[]) => void;
}) {
  const { i18n } = useLingui();
  const offered = new Set<Scope>(scopesAddableBy(role));
  return (
    <fieldset className="flex flex-col gap-3" data-testid="key-scopes">
      <legend className="text-sm font-medium">
        <Trans id="api_keys.create.scopes">What the key may do</Trans>
      </legend>
      {SCOPE_GROUPS.map((group) => (
        <CheckboxGroup
          key={group.id}
          value={value.filter((scope) => group.scopes.includes(scope))}
          onChange={(next) =>
            onChange([...value.filter((scope) => !group.scopes.includes(scope)), ...(next as Scope[])])
          }
          className="flex flex-col gap-1"
        >
          <Label className="text-sm text-text-muted">{i18n._(group.title)}</Label>
          {group.scopes
            .filter((scope) => offered.has(scope))
            .map((scope) => (
              <Checkbox
                key={scope}
                value={scope}
                data-testid={`key-scope-${scope}`}
                className="group flex min-h-6 pointer-coarse:min-h-11 items-center gap-3 outline-none"
              >
                <Box />
                <span>{i18n._(SCOPE_NAMES[scope])}</span>
              </Checkbox>
            ))}
        </CheckboxGroup>
      ))}
    </fieldset>
  );
}

function ReachChoices({
  workspaces,
  value,
  onChange,
}: {
  workspaces: readonly Workspace[];
  value: string[];
  onChange: (ids: string[]) => void;
}) {
  if (workspaces.length < 2) return null;
  return (
    <CheckboxGroup value={value} onChange={onChange} className="flex flex-col gap-1">
      <Label className="text-sm font-medium">
        <Trans id="api_keys.create.reach">Workspaces the key reaches</Trans>
      </Label>
      {workspaces.map((workspace) => (
        <Checkbox
          key={workspace.id}
          value={workspace.id}
          data-testid={`key-reach-${workspace.id}`}
          className="group flex min-h-6 pointer-coarse:min-h-11 items-center gap-3 outline-none"
        >
          <Box />
          <bdi>{workspace.name}</bdi>
        </Checkbox>
      ))}
    </CheckboxGroup>
  );
}

interface Choices {
  name: string;
  scopes: Scope[];
  reach: string[];
  expiry: Expiry;
  reason: string;
}

function ExpiryFields({ choices, set }: { choices: Choices; set: (change: Partial<Choices>) => void }) {
  const { t } = useLingui();
  const names: Record<Expiry, string> = {
    "30": t({ id: "api_keys.expiry.30", message: "30 days" }),
    "90": t({ id: "api_keys.expiry.90", message: "90 days (recommended)" }),
    "364": t({ id: "api_keys.expiry.year", message: "1 year" }),
    never: t({ id: "api_keys.expiry.never", message: "No expiry" }),
  };
  return (
    <>
      <Select
        label={t({ id: "api_keys.create.expiry", message: "Expires" })}
        testId="key-expiry"
        value={choices.expiry}
        onChange={(expiry) => set({ expiry: expiry as Expiry })}
        options={EXPIRIES.map((value) => ({ value, label: names[value] }))}
      />
      {choices.expiry === "never" ? (
        <TextField
          label={t({ id: "api_keys.create.reason", message: "Why this key never expires" })}
          testId="key-reason"
          maxLength={MAX_REASON}
          value={choices.reason}
          onChange={(reason) => set({ reason })}
        />
      ) : null}
    </>
  );
}

// What stands in for the key until the person asks to see it, so a shared screen or a picture does not carry it.
const masked = (secret: string) => `${secret.slice(0, 4)}${"•".repeat(24)}`;

function SecretKey({ secret }: { secret: string }) {
  const [shown, setShown] = useState(false);
  const [copy, setCopy] = useState<"idle" | "done" | "failed">("idle");
  const copyKey = async () => {
    try {
      await navigator.clipboard.writeText(secret);
      setCopy("done");
    } catch {
      // A key that cannot be copied has to be readable, or it is lost.
      setCopy("failed");
      setShown(true);
    }
  };
  return (
    <>
      <p className="break-all rounded-md bg-surface-muted p-3">
        <code dir="ltr" data-testid="key-secret">
          {shown ? secret : masked(secret)}
        </code>
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <Button data-testid="key-show" onPress={() => setShown((now) => !now)}>
          {shown ? (
            <Trans id="api_keys.shown.hide">Hide key</Trans>
          ) : (
            <Trans id="api_keys.shown.show">Show key</Trans>
          )}
        </Button>
        <Button data-testid="key-copy" onPress={() => void copyKey()}>
          <Trans id="api_keys.shown.copy">Copy key</Trans>
        </Button>
        <span role="status" className="sr-only">
          {shown ? (
            <Trans id="api_keys.shown.visible">The key is on the screen.</Trans>
          ) : (
            <Trans id="api_keys.shown.hidden">The key is hidden.</Trans>
          )}
        </span>
        <span role="status" className="text-sm" data-testid="key-copy-state">
          {copy === "done" ? <Trans id="api_keys.shown.copied">Copied.</Trans> : null}
          {copy === "failed" ? (
            <Trans id="api_keys.shown.copy_failed">
              It could not be copied. Select the key above and copy it by hand.
            </Trans>
          ) : null}
        </span>
      </div>
    </>
  );
}

function ShownOnce({ secret, onDone }: { secret: string; onDone: () => void }) {
  const [saved, setSaved] = useState(false);
  return (
    <div className="flex flex-col gap-4" data-testid="key-shown">
      <p role="status">
        <Trans id="api_keys.shown.intro">
          Your key is ready. It is shown only now. Copy it and keep it somewhere safe; we cannot show it
          again.
        </Trans>
      </p>
      <SecretKey secret={secret} />
      <Checkbox
        isSelected={saved}
        onChange={setSaved}
        data-testid="key-saved"
        className="group flex min-h-6 pointer-coarse:min-h-11 items-center gap-3 outline-none"
      >
        <Box />
        <Trans id="api_keys.shown.saved">I have saved this key</Trans>
      </Checkbox>
      <div className="flex justify-end">
        <Button data-testid="key-done" aria-disabled={!saved} onPress={onDone}>
          <Trans id="api_keys.shown.done">Done</Trans>
        </Button>
      </div>
    </div>
  );
}

interface Where {
  organization: string;
  /** The workspaces of the organization in which the person may manage developers. */
  workspaces: readonly Workspace[];
  current: string;
  role: string;
}

function KeyForm({
  organization,
  workspaces,
  current,
  role,
  onClose,
  onMade,
  onPending,
}: Where & { onClose: () => void; onMade: (secret: string) => void; onPending: (pending: boolean) => void }) {
  const { t } = useLingui();
  const stepUp = useStepUp();
  const [choices, setChoices] = useState<Choices>({
    name: "",
    scopes: ["posts:read"],
    reach: [current],
    expiry: DEFAULT_EXPIRY,
    reason: "",
  });
  const [invalid, setInvalid] = useState(false);
  const set = (change: Partial<Choices>) => setChoices((now) => ({ ...now, ...change }));
  const missing =
    choices.name.trim() === "" ||
    choices.scopes.length === 0 ||
    choices.reach.length === 0 ||
    (choices.expiry === "never" && choices.reason.trim() === "");
  const save = useChange(async () => {
    const body = {
      name: choices.name.trim(),
      scopes: choices.scopes,
      workspace_ids: choices.reach,
      ...(choices.expiry === "never"
        ? { never_expires_reason: choices.reason.trim() }
        : { expires_at: expiryAt(choices.expiry, Date.now()) }),
    };
    const made = await stepUp(() =>
      request(createdSchema, createPath(organization), { method: "POST", body }),
    );
    onMade(made.key);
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
        label={t({ id: "api_keys.create.name", message: "Name" })}
        testId="key-name"
        maxLength={MAX_NAME}
        value={choices.name}
        onChange={(name) => set({ name })}
        {...(invalid && choices.name.trim() === ""
          ? { errorMessage: t({ id: "api_keys.create.name_bad", message: "Enter a name for the key." }) }
          : {})}
      />
      <ScopeChoices role={role} value={choices.scopes} onChange={(scopes) => set({ scopes })} />
      <DailyLimitNote scopes={choices.scopes} />
      <ReachChoices workspaces={workspaces} value={choices.reach} onChange={(reach) => set({ reach })} />
      <ExpiryFields choices={choices} set={set} />
      {invalid ? (
        <p role="alert" className="text-sm text-danger" data-testid="key-invalid">
          <Trans id="api_keys.create.incomplete">
            Choose a name, at least one thing the key may do, and an expiry or a reason for none.
          </Trans>
        </p>
      ) : null}
      {save.failure ? <ErrorPanel focusOnMount error={save.failure} {...createCopy(save.failure)} /> : null}
      <div className="flex flex-wrap justify-end gap-3">
        <Button aria-disabled={save.pending} onPress={onClose} data-testid="key-cancel">
          <Trans id="api_keys.create.cancel">Cancel</Trans>
        </Button>
        <SubmitButton testId="key-create" pending={save.pending} online={save.online}>
          <Trans id="api_keys.create.submit">Create key</Trans>
        </SubmitButton>
      </div>
    </Form>
  );
}

// The key lives in this one state, so closing the dialog drops it: it is never written to a cache or to storage.
export function CreateKeyDialog({
  onClose,
  onDone,
  ...where
}: Where & { onClose: () => void; onDone: () => void }) {
  const [secret, setSecret] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  return (
    <Dialog
      isOpen
      locked={pending || secret !== null}
      onOpenChange={(open) => !open && onClose()}
      title={
        secret === null ? (
          <Trans id="api_keys.create.title">Create an API key</Trans>
        ) : (
          <Trans id="api_keys.shown.title">Your new key</Trans>
        )
      }
    >
      {secret === null ? (
        <KeyForm {...where} onClose={onClose} onMade={setSecret} onPending={setPending} />
      ) : (
        <ShownOnce
          secret={secret}
          onDone={() => {
            onClose();
            onDone();
          }}
        />
      )}
    </Dialog>
  );
}
