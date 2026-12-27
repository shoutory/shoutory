import { Trans, useLingui } from "@lingui/react/macro";
import { type ReactNode, useRef } from "react";
import { z } from "zod";
import { useLoad } from "../account/use-load";
import { type ApiError, request } from "../http/client";
import { useNeedsServer } from "../shell/offline-banner";
import { changeCopy, useChange } from "../ui/change-actions";
import { DirText } from "../ui/dir-text";
import { ErrorPanel } from "../ui/error-panel";
import { LoadingStatus } from "../ui/loading-status";
import { Switch } from "../ui/switch";

const saved = z.object({ user_id: z.string(), needs_approval: z.boolean() });
const policyState = z.object({ approval_required: z.boolean() });

const HELP = "member-approval-help";
const NO_POLICY = "member-approval-nopolicy";
const OFFLINE = "member-approval-offline";

/**
 * The note on what the switch does, then the list. Both wait for the policy, so the list does not move when the
 * line about a missing policy arrives.
 */
export function WithApprovalNote({ workspaceId, children }: { workspaceId: string; children: ReactNode }) {
  const { state, reload } = useLoad(policyState, `/api/v1/workspaces/${workspaceId}/approval-policy`);
  const needs = useNeedsServer();
  if (state.status === "loading")
    return (
      <LoadingStatus
        label={<Trans id="system.loading">Loading</Trans>}
        shape="table"
        retry={reload}
        reserve="min-h-56"
      />
    );
  return (
    <div className="flex flex-col gap-3">
      <p id={HELP} className="text-sm text-text-muted">
        <Trans id="members.needsapproval.help">
          When this is on for a member, their posts, and posts from apps they connect, wait for approval under
          the workspace approval policy. Posts already scheduled without approval are held at their time.
          Approved posts are not affected.
        </Trans>
      </p>
      {state.status === "done" && !state.data.approval_required ? (
        <p id={NO_POLICY} data-testid="member-approval-nopolicy" className="text-sm text-text-muted">
          <Trans id="members.needsapproval.nopolicy">
            No approval policy is active, so this has no effect yet.
          </Trans>
        </p>
      ) : null}
      {"reason" in needs ? (
        <p id={OFFLINE} data-testid={OFFLINE} className="text-sm text-text-muted">
          {needs.reason}
        </p>
      ) : null}
      {children}
    </div>
  );
}

export function ApprovalSwitch({
  workspaceId,
  userId,
  name,
  needsApproval,
  refresh,
  onFailure,
}: {
  workspaceId: string;
  userId: string;
  name: string;
  needsApproval: boolean;
  refresh: () => void;
  onFailure: (error: ApiError) => void;
}) {
  const { t } = useLingui();
  const needs = useNeedsServer();
  const chosen = useRef(needsApproval);
  const change = useChange(async () => {
    const path = `/api/v1/workspaces/${workspaceId}/members/${userId}/needs-approval`;
    await request(saved, path, { method: "PUT", body: { needs_approval: chosen.current } });
    refresh();
  }, onFailure);
  return (
    <div data-testid="member-approval">
      <Switch
        label={
          <span>
            <span aria-hidden="true" className="whitespace-nowrap max-lg:sr-only">
              <Trans id="members.needsapproval.short">Needs approval</Trans>
            </span>
            <span className="sr-only">
              <Trans id="members.needsapproval.label">Needs approval for this member's posts</Trans>{" "}
              <DirText>{name}</DirText>
            </span>
          </span>
        }
        isSelected={needsApproval}
        onChange={(next) => {
          chosen.current = next;
          void change.run();
        }}
        busy={change.pending}
        busyText={t({ id: "members.needsapproval.saving", message: "Saving…" })}
        unavailable={"reason" in needs}
        describedBy={"reason" in needs ? `${HELP} ${NO_POLICY} ${OFFLINE}` : `${HELP} ${NO_POLICY}`}
      />
      {change.failure ? (
        <ErrorPanel focusOnMount error={change.failure} {...changeCopy(change.failure)} />
      ) : null}
    </div>
  );
}
