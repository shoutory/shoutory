import { Trans, useLingui } from "@lingui/react/macro";
import { type FormEvent, type ReactNode, useState } from "react";
import { Form } from "react-aria-components";
import { Link, useLoaderData } from "react-router";
import { AuthFrame, useActions } from "../../../auth/auth-frame";
import { useStepUp } from "../../../auth/step-up";
import { type ApiError, request } from "../../../http/client";
import type { ShellData, Workspace } from "../../../shell/shell-data";
import { Button } from "../../../ui/button";
import { changeCopy } from "../../../ui/change-actions";
import { ErrorPanel } from "../../../ui/error-panel";
import { LoadingStatus } from "../../../ui/loading-status";
import { TextField } from "../../../ui/text-field";
import {
  APPROVE_PATH,
  approvedSchema,
  DENY_PATH,
  deniedSchema,
  deviceCopy,
  LOOKUP_PATH,
  type LoginRequest,
  requestSchema,
} from "./device-data";
import { RequestDetails } from "./device-request";
import { Workspaces } from "./device-workspaces";

type View = { at: "enter" } | { at: "review"; request: LoginRequest } | { at: "approved" } | { at: "denied" };
type Actions = ReturnType<typeof useActions>;

function CodeForm({
  actions,
  code,
  onCode,
  onSubmit,
}: {
  actions: Actions;
  code: string;
  onCode: (next: string) => void;
  onSubmit: () => void;
}) {
  const { t } = useLingui();
  const offline = useOfflineReason(actions.online);
  const empty = code.trim() === "";
  const held = actions.busy !== null || !actions.online || empty;
  const reason =
    offline ?? (empty ? t({ id: "device.need_code", message: "Type the code first." }) : undefined);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!held) onSubmit();
  };
  return (
    <Form onSubmit={submit} className="flex flex-col gap-4">
      <TextField
        label={t({ id: "device.code_label", message: "Code from your terminal" })}
        testId="device-code"
        value={code}
        onChange={onCode}
        maxLength={32}
        autoComplete="off"
        ltr
      />
      <Button
        type="submit"
        data-testid="device-continue"
        busy={actions.busy === "lookup"}
        aria-disabled={held}
        {...(reason === undefined ? {} : { reason })}
      >
        <Trans id="device.continue">Continue</Trans>
      </Button>
      {actions.busy === "lookup" ? (
        <LoadingStatus label={<Trans id="system.loading">Loading</Trans>} shape="detail" />
      ) : null}
    </Form>
  );
}

/** Why nothing can be sent now, when the reason is that the server cannot be reached. */
function useOfflineReason(online: boolean): string | undefined {
  const { t } = useLingui();
  return online ? undefined : t({ id: "auth.offline", message: "You are offline. This needs the server." });
}

function Buttons({
  actions,
  unapprovable,
  onDecide,
}: {
  actions: Actions;
  /** Why this login cannot be approved as it stands. */
  unapprovable: string | undefined;
  onDecide: (name: "approve" | "deny") => void;
}) {
  const offline = useOfflineReason(actions.online);
  const held = actions.busy !== null || !actions.online;
  const why = offline ?? unapprovable;
  return (
    // Each button has a column of its own, so its reason sits under it and not in the other button's place.
    <div className="grid grid-cols-2 items-start gap-3">
      <div className="flex flex-col gap-1">
        <Button
          className="w-full"
          rank="primary"
          data-testid="device-approve"
          busy={actions.busy === "approve"}
          aria-disabled={held || unapprovable !== undefined}
          {...(why === undefined ? {} : { reason: why })}
          onPress={() => !held && unapprovable === undefined && onDecide("approve")}
        >
          <Trans id="device.approve">Approve</Trans>
        </Button>
      </div>
      <div className="flex flex-col gap-1">
        <Button
          className="w-full"
          data-testid="device-deny"
          busy={actions.busy === "deny"}
          aria-disabled={held}
          {...(offline === undefined ? {} : { reason: offline })}
          onPress={() => !held && onDecide("deny")}
        >
          <Trans id="device.deny">Deny</Trans>
        </Button>
      </div>
    </div>
  );
}

const connectedApps = (
  <Link to="/account/connected-apps" className="text-link underline">
    <Trans id="connected_apps.title">Connected apps</Trans>
  </Link>
);

function Warning() {
  return (
    <>
      <p
        className="rounded-md border-s-4 border-attention bg-attention-bg px-4 py-2 font-medium"
        data-testid="device-warning"
      >
        <Trans id="device.warning">
          Approve only if you started this yourself. Never approve a code someone sent you.
        </Trans>
      </p>
      <p className="text-sm text-text-muted" data-testid="device-remove-later">
        <Trans id="device.remove_later">You can remove this access at any time under Account:</Trans>{" "}
        {connectedApps}
      </p>
    </>
  );
}

function Outcome({ approved }: { approved: boolean }) {
  return (
    <div className="flex flex-col gap-3" data-testid="device-done">
      {approved ? (
        <>
          <p className="text-md font-medium">
            <Trans id="device.approved">Return to your terminal.</Trans>
          </p>
          <p className="text-sm text-text-muted">
            <Trans id="device.approved_later">To remove this access later, open:</Trans> {connectedApps}
          </p>
        </>
      ) : (
        <p>
          <Trans id="device.denied">You denied the request. Nothing was shared.</Trans>
        </p>
      )}
    </div>
  );
}

function Review({
  asked,
  typed,
  workspaces,
  actions,
  onDecide,
}: {
  asked: LoginRequest;
  typed: string;
  workspaces: readonly Workspace[];
  actions: Actions;
  onDecide: (name: "approve" | "deny", chosen: string[]) => void;
}) {
  const { t } = useLingui();
  const only = workspaces.length === 1 ? [workspaces[0]?.id ?? ""] : [];
  const [chosen, setChosen] = useState<string[]>(only);
  const missing =
    workspaces.length === 0
      ? t({ id: "device.none_to_connect", message: "There is no workspace to connect." })
      : t({ id: "device.need_workspace", message: "Choose a workspace first." });
  return (
    <>
      <RequestDetails request={asked} typed={typed} />
      <Workspaces
        workspaces={workspaces}
        reached={asked.reached}
        scopes={asked.scopes}
        chosen={chosen}
        onChange={setChosen}
      />
      <Warning />
      <Buttons
        actions={actions}
        unapprovable={chosen.length === 0 ? missing : undefined}
        onDecide={(name) => onDecide(name, chosen)}
      />
    </>
  );
}

function useDeviceLogin() {
  const [view, setView] = useState<View>({ at: "enter" });
  const [code, setCode] = useState("");
  const [deciding, setDeciding] = useState(false);
  const stepUp = useStepUp();
  // A code that stopped being good while it was looked at sends the person back to type the next one.
  const actions = useActions((error: ApiError) => {
    if (error.code === "not_found") setView({ at: "enter" });
  });
  const lookUp = () => {
    setDeciding(false);
    void actions.run("lookup", async () => {
      const body = { user_code: code };
      const found = await request(requestSchema, LOOKUP_PATH, { method: "POST", body });
      setView({ at: "review", request: found });
    });
  };
  const decide = (name: "approve" | "deny", workspaceIds: string[]) => {
    setDeciding(true);
    void actions.run(name, async () => {
      if (name === "deny") {
        await request(deniedSchema, DENY_PATH, { method: "POST", body: { user_code: code } });
        return setView({ at: "denied" });
      }
      const body = { user_code: code, workspace_ids: workspaceIds };
      await stepUp(() => request(approvedSchema, APPROVE_PATH, { method: "POST", body }));
      setView({ at: "approved" });
    });
  };
  return { view, code, setCode, deciding, actions, lookUp, decide };
}

const TITLES: Readonly<Record<View["at"], ReactNode>> = {
  enter: <Trans id="device.enter_title">Log in from your terminal</Trans>,
  review: <Trans id="device.title">An app is asking to use your account</Trans>,
  approved: <Trans id="device.approved_title">You approved the login</Trans>,
  denied: <Trans id="device.denied_title">You denied the login</Trans>,
};

export function DevicePage() {
  const shell = useLoaderData() as ShellData;
  const { view, code, setCode, deciding, actions, lookUp, decide } = useDeviceLogin();
  if ("error" in shell) {
    return (
      <AuthFrame title={TITLES.enter}>
        <ErrorPanel
          error={shell.error}
          {...changeCopy(shell.error)}
          onRetry={() => window.location.reload()}
        />
      </AuthFrame>
    );
  }
  const workspaces = shell.workspaces.filter((workspace) => workspace.archived_at === null);
  const nameOf = (id: unknown) => workspaces.find((workspace) => workspace.id === id)?.name ?? String(id);
  return (
    <AuthFrame title={TITLES[view.at]} step={view.at} holdFocus={actions.failure !== null}>
      {actions.failure ? (
        <ErrorPanel
          focusOnMount
          error={actions.failure}
          {...deviceCopy(actions.failure, deciding, nameOf, workspaces.length === 1)}
        />
      ) : null}
      {view.at === "enter" ? (
        <CodeForm actions={actions} code={code} onCode={setCode} onSubmit={lookUp} />
      ) : null}
      {view.at === "review" ? (
        <Review
          asked={view.request}
          typed={code}
          workspaces={workspaces}
          actions={actions}
          onDecide={decide}
        />
      ) : null}
      {view.at === "approved" || view.at === "denied" ? <Outcome approved={view.at === "approved"} /> : null}
    </AuthFrame>
  );
}
