import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { Checkbox } from "react-aria-components";
import { useLoaderData, useLocation } from "react-router";
import { useLoad } from "../../../account/use-load";
import { AuthFrame, useActions } from "../../../auth/auth-frame";
import { useStepUp } from "../../../auth/step-up";
import { ApiError, request } from "../../../http/client";
import type { ShellData, Workspace } from "../../../shell/shell-data";
import { Box } from "../../../ui/box";
import { Button } from "../../../ui/button";
import { changeCopy, Listed } from "../../../ui/change-actions";
import { DirText, nameList } from "../../../ui/dir-text";
import { ErrorPanel } from "../../../ui/error-panel";
import { DELETE_BARRED_WHAT } from "../device/device-data";
import { WorkspaceChooser } from "../workspace-chooser";
import { WRITING_SCOPES } from "../writing-scopes";
import {
  type ClientDisplay,
  CONSENT_PATH,
  callbackAddress,
  consentAnswer,
  displayPath,
  displaySchema,
  scopeWords,
  signedRequestOf,
} from "./consent-data";

function Invalid() {
  return (
    <AuthFrame title={<Trans id="oauth.consent.invalid.title">This request cannot be used</Trans>}>
      <ErrorPanel
        what={<Trans id="oauth.consent.invalid.what">The app's request has expired or is not valid</Trans>}
        meaning={
          <Trans id="oauth.consent.invalid.meaning">
            Nothing was shared. Go back to the app and start the connection again.
          </Trans>
        }
      />
    </AuthFrame>
  );
}

// Where the app will be sent back to: the one place a stranger's app cannot choose its own words.
function Callback({ host, local }: { host: string | null; local: boolean }) {
  if (host === null && !local) return null;
  return (
    <span data-testid="consent-callback">
      {local ? (
        <Trans id="oauth.consent.own_computer">It runs on your own computer.</Trans>
      ) : (
        <Trans id="oauth.consent.callback">
          It sends you back to <DirText dir="ltr">{host}</DirText>
        </Trans>
      )}
    </span>
  );
}

function Publisher({ display }: { display: ClientDisplay }) {
  const host = display.publisher_host;
  return (
    <div className="flex flex-col gap-1 text-sm text-text-muted" data-testid="consent-publisher">
      {host === null ? (
        <Trans id="oauth.consent.publisher_unknown">The app does not say who publishes it.</Trans>
      ) : (
        // One item of the column, so the label and the address share a line in either direction.
        <span>
          <Trans id="oauth.consent.publisher">
            Published by <DirText dir="ltr">{host}</DirText>
          </Trans>
        </span>
      )}
      <Callback host={display.redirect_host} local={display.redirect_local} />
      {display.verified ? null : (
        <strong className="text-text" data-testid="consent-unverified">
          <Trans id="oauth.consent.unverified">
            Not verified: Shoutory has not checked who made this app.
          </Trans>
        </strong>
      )}
    </div>
  );
}

const DECIDE = "approvals:decide";

// Deciding approvals is asked for on its own, so the box starts empty.
function DecideBox({ value, onChange }: { value: boolean; onChange: (next: boolean) => void }) {
  return (
    <Checkbox
      isSelected={value}
      onChange={onChange}
      data-testid="consent-decide-box"
      className="group flex min-h-6 pointer-coarse:min-h-11 items-center gap-3 outline-none"
    >
      <Box />
      <span>
        <Trans id="oauth.consent.decide_box">Let it approve or reject posts that wait for approval</Trans>
      </span>
    </Checkbox>
  );
}

function ScopeList({
  scopes,
  decide,
  onDecide,
}: {
  scopes: readonly string[];
  decide: boolean;
  onDecide: (next: boolean) => void;
}) {
  const { i18n } = useLingui();
  const granted = decide ? scopes : scopes.filter((code) => code !== DECIDE);
  return (
    <section className="flex flex-col gap-2">
      <h2 className="text-md font-medium">
        <Trans id="oauth.consent.can_do">What it will be able to do</Trans>
      </h2>
      <ul className="list-disc ps-5" data-testid="consent-scopes">
        {granted.map((code) => {
          const words = scopeWords(code);
          return <li key={code}>{typeof words === "string" ? words : i18n._(words)}</li>;
        })}
      </ul>
      {scopes.some((code) => WRITING_SCOPES.has(code)) ? (
        <p className="text-sm text-text-muted" data-testid="consent-limit">
          <Trans id="agents.policy.consent_limit">
            It starts with a limit of 3 posts a day. An Owner or an Admin can change that under Agents.
          </Trans>
        </p>
      ) : null}
      {scopes.includes(DECIDE) ? <DecideBox value={decide} onChange={onDecide} /> : null}
      {granted.includes(DECIDE) ? (
        <p className="text-sm text-text-muted" data-testid="consent-decide">
          <Trans id="agents.policy.consent_decide">
            It can approve or reject posts that wait for approval, but only where your own role may decide
            them.
          </Trans>
        </p>
      ) : null}
    </section>
  );
}

// What the person is promised it cannot do follows what the grant will hold, not what the app asked for.
function NeverList({ granted }: { granted: readonly string[] }) {
  return (
    <section className="flex flex-col gap-2" data-testid="consent-never">
      <h2 className="text-md font-medium">
        <Trans id="oauth.consent.never">It will not</Trans>
      </h2>
      <ul className="list-disc ps-5">
        <li>
          {granted.includes("posts:delete") ? (
            <Trans id="oauth.consent.never.delete_yet">
              Delete posts yet: it may do so only once an Owner or Admin allows deleting for it under Agents
            </Trans>
          ) : (
            <Trans id="oauth.consent.never.delete">Delete posts</Trans>
          )}
        </li>
        {granted.includes("channels:manage") ? null : (
          <li>
            <Trans id="oauth.consent.never.channels">Connect or disconnect channels</Trans>
          </li>
        )}
        {granted.includes(DECIDE) ? null : (
          <li>
            <Trans id="oauth.consent.never.approve">Approve or reject posts</Trans>
          </li>
        )}
      </ul>
    </section>
  );
}

// Said only when the app may publish and none of the chosen workspaces holds its posts for approval.
function PublishesDirectly() {
  return (
    <p className="text-sm text-text-muted">
      <strong className="text-text">
        <Trans id="agents.policy.bounded.title">This agent publishes directly, within its daily limit</Trans>
      </strong>{" "}
      <Trans id="agents.policy.cap.help">Over the cap, posts wait for a person instead of failing.</Trans>
    </p>
  );
}

function needsApprovalNote(workspace: Workspace) {
  return workspace.needs_approval ? (
    <span className="block text-sm text-text-muted">
      <Trans id="oauth.consent.needs_approval">
        Posts from this app wait for approval first, because your account in this workspace needs it.
      </Trans>
    </span>
  ) : null;
}

// A first policy allows drafts and scheduling, not sending at once, so `posts:create` alone publishes nothing.
function publishesDirectly(
  scopes: readonly string[],
  chosen: readonly string[],
  workspaces: readonly Workspace[],
) {
  const marked = workspaces.some((one) => one.needs_approval && chosen.includes(one.id));
  return !marked && chosen.length > 0 && scopes.includes("posts:schedule");
}

const REFUSED = {
  what: <Trans id="oauth.consent.failed.what">The connection was not made</Trans>,
  meaning: (
    <Trans id="oauth.consent.failed.meaning">
      Nothing was shared. Go back to the app and start again, or try this page once more.
    </Trans>
  ),
};

// The server names the workspaces where this person may not allow deleting; nothing else can be done about it here.
function refusalCopy(failure: ApiError, workspaces: readonly Workspace[]) {
  const barred = failure.code === "forbidden" ? failure.lists?.workspaces : undefined;
  if (barred) {
    const names = nameList(barred.map((id) => workspaces.find((one) => one.id === id)?.name ?? String(id)));
    return {
      what: DELETE_BARRED_WHAT,
      // A person with one workspace has no box to untick.
      meaning:
        workspaces.length === 1 ? (
          <Trans id="oauth.consent.delete_barred.meaning_one">
            You are neither in: <span>{names}</span>. Nothing was shared. Deny this request.
          </Trans>
        ) : (
          <Trans id="oauth.consent.delete_barred.meaning">
            You are neither in: <span>{names}</span>. Nothing was shared. Untick those workspaces or deny this
            request.
          </Trans>
        ),
    };
  }
  if (failure.code === "validation_failed" || failure.code === "not_found") return REFUSED;
  return changeCopy(failure);
}

function Decision({
  display,
  oauthQuery,
  workspaces,
}: {
  display: ClientDisplay;
  oauthQuery: string;
  workspaces: readonly Workspace[];
}) {
  const only = workspaces.length === 1 ? [workspaces[0]?.id ?? ""] : [];
  const [chosen, setChosen] = useState<string[]>(only);
  const [leaving, setLeaving] = useState(false);
  const [decides, setDecides] = useState(false);
  const actions = useActions();
  const stepUp = useStepUp();
  const decide = (name: "allow" | "deny") =>
    actions.run(name, async () => {
      const body =
        name === "allow"
          ? {
              accept: true,
              oauth_query: oauthQuery,
              workspace_ids: chosen,
              ...(decides && { decide_approvals: true }),
            }
          : { accept: false, oauth_query: oauthQuery };
      const answer = await stepUp(() =>
        request(consentAnswer, CONSENT_PATH, { method: "POST", body, envelope: false }),
      );
      const target = callbackAddress(answer.url);
      if (target === null) throw new ApiError("invalid_response", 200);
      setLeaving(true);
      window.location.assign(target);
    });
  const held = actions.busy !== null || leaving;
  const cannotAllow = chosen.length === 0;
  const writes = (display.scopes ?? []).some((code) => WRITING_SCOPES.has(code));
  const failure = actions.failure;
  return (
    <div className="flex flex-col gap-5">
      <Publisher display={display} />
      <ScopeList scopes={display.scopes ?? []} decide={decides} onDecide={setDecides} />
      <NeverList granted={(display.scopes ?? []).filter((code) => decides || code !== DECIDE)} />
      <WorkspaceChooser
        testId="consent"
        none={
          <Trans id="oauth.consent.no_workspace">
            You are not a member of any workspace, so there is nothing to share. You can deny this request.
          </Trans>
        }
        workspaces={workspaces}
        value={chosen}
        onChange={setChosen}
        // An app that writes nothing has no post to wait for approval.
        {...(writes && { note: needsApprovalNote })}
      />
      {publishesDirectly(display.scopes ?? [], chosen, workspaces) ? <PublishesDirectly /> : null}
      <p className="text-sm text-text-muted">
        <Trans id="oauth.consent.ceiling">
          The app can never do more than your own role allows, and you can remove its access at any time under
          Connected apps.
        </Trans>
      </p>
      {failure ? <ErrorPanel focusOnMount error={failure} {...refusalCopy(failure, workspaces)} /> : null}
      <div className="grid grid-cols-2 gap-3">
        <Button
          className="w-full"
          data-testid="consent-allow"
          busy={actions.busy === "allow"}
          aria-disabled={held || cannotAllow || !actions.online}
          onPress={() => !held && !cannotAllow && void decide("allow")}
        >
          <Trans id="oauth.consent.allow">Allow</Trans>
        </Button>
        <Button
          className="w-full"
          data-testid="consent-deny"
          busy={actions.busy === "deny"}
          aria-disabled={held || !actions.online}
          onPress={() => !held && void decide("deny")}
        >
          <Trans id="oauth.consent.deny">Deny</Trans>
        </Button>
      </div>
    </div>
  );
}

function Request({ clientId, oauthQuery }: { clientId: string; oauthQuery: string }) {
  const shell = useLoaderData() as ShellData;
  const { state, reload } = useLoad(displaySchema, displayPath(clientId, oauthQuery));
  if (state.status === "failed" && state.error.state === "not_found") return <Invalid />;
  if (state.status === "done" && state.data.scopes === null) return <Invalid />;
  const name = state.status === "done" ? (state.data.name ?? state.data.client_id) : "";
  const title =
    state.status === "done" ? (
      <Trans id="oauth.consent.title">
        Allow <DirText>{name}</DirText> to use Shoutory for you?
      </Trans>
    ) : (
      <Trans id="oauth.consent.title_loading">Connect an app</Trans>
    );
  return (
    <AuthFrame title={title} step={state.status}>
      <Listed state={state} reload={reload} shape="form" reserve="min-h-56">
        {(display) =>
          "error" in shell ? (
            <ErrorPanel
              error={shell.error}
              {...changeCopy(shell.error)}
              onRetry={() => window.location.reload()}
            />
          ) : (
            <Decision
              display={display}
              oauthQuery={oauthQuery}
              workspaces={shell.workspaces.filter((workspace) => workspace.archived_at === null)}
            />
          )
        }
      </Listed>
    </AuthFrame>
  );
}

export function ConsentPage() {
  const { search } = useLocation();
  const signed = signedRequestOf(search);
  if (signed === null) return <Invalid />;
  return <Request clientId={signed.clientId} oauthQuery={signed.oauthQuery} />;
}
