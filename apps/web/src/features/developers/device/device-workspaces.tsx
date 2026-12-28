import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { formatNumber } from "../../../i18n/i18n";
import { useSupervisedBody } from "../../../settings/agents/supervised-body";
import type { Workspace } from "../../../shell/shell-data";
import { useFormatPrefs } from "../../../ui/localized";
import { WorkspaceChooser } from "../workspace-chooser";
import { DEFAULT_POLICY, type LoginRequest, type Policy } from "./device-data";

function PolicyLine({
  id,
  name,
  policy,
  schedules,
  replaces = false,
  held,
}: {
  id: string;
  name: string;
  policy: Policy;
  /** The login asks to schedule, which a first policy allows; it does not allow sending at once. */
  schedules: boolean;
  /** Posts sent from the command line there wait for approval. */
  held: boolean;
  /** The app was approved here before, and this choice writes over what it may do. */
  replaces?: boolean;
}) {
  const { t } = useLingui();
  const count = policy.daily_post_cap;
  const shown = formatNumber(count, useFormatPrefs());
  const supervised = useSupervisedBody(count);
  const limit = t({
    id: "device.daily_limit",
    message: plural(count, { one: `Up to ${shown} post a day.`, other: `Up to ${shown} posts a day.` }),
  });
  return (
    <li data-testid={`device-policy-${id}`} data-mode={policy.mode} className="min-w-0 text-sm break-words">
      <bdi className="font-medium">{name}</bdi>
      {policy.mode === "supervised" ? (
        <span className="block">
          <Trans id="device.supervised_title">A person approves before this app publishes anything</Trans>
        </span>
      ) : held && schedules ? (
        <span className="block">
          <Trans id="device.waits">Posts sent from this command line wait for approval first.</Trans>
        </span>
      ) : schedules ? (
        <span className="block">
          <Trans id="device.bounded_title">This app publishes directly, within its daily limit</Trans>
        </span>
      ) : null}
      <span className="block text-text-muted">{policy.mode === "supervised" ? supervised : limit}</span>
      {replaces ? (
        <span className="block font-medium">
          <Trans id="device.replaces">
            You approved it before. This choice replaces what every terminal login may do there.
          </Trans>
        </span>
      ) : null}
    </li>
  );
}

const commandLineWaits = (workspaces: readonly Workspace[], id: string) =>
  workspaces.some((one) => one.id === id && one.app_approval_origins.includes("cli"));

function Reached({
  rows,
  schedules,
  workspaces,
}: {
  rows: LoginRequest["reached"];
  schedules: boolean;
  workspaces: readonly Workspace[];
}) {
  if (rows.length === 0) return null;
  return (
    <section className="flex flex-col gap-2" data-testid="device-reached">
      <h2 className="text-md font-medium">
        <Trans id="device.also_reaches">It will also reach, because you approved it before</Trans>
      </h2>
      <ul className="flex flex-col gap-2">
        {rows.map((row) => (
          <PolicyLine
            key={row.workspace_id}
            id={row.workspace_id}
            name={row.name}
            policy={row}
            schedules={schedules}
            held={commandLineWaits(workspaces, row.workspace_id)}
          />
        ))}
      </ul>
    </section>
  );
}

/** The workspaces to choose, the limits each chosen one puts on the app, and those it reaches already. */
export function Workspaces({
  workspaces,
  reached,
  scopes,
  chosen,
  onChange,
}: {
  workspaces: readonly Workspace[];
  reached: LoginRequest["reached"];
  scopes: LoginRequest["scopes"];
  chosen: string[];
  onChange: (next: string[]) => void;
}) {
  const schedules = scopes.includes("posts:schedule");
  const picked = workspaces.filter((workspace) => chosen.includes(workspace.id));
  const before = (id: string) => reached.find((row) => row.workspace_id === id);
  return (
    <>
      <WorkspaceChooser
        testId="device"
        none={
          <Trans id="device.no_workspace">
            You have no workspace you can connect. You can deny this request.
          </Trans>
        }
        workspaces={workspaces}
        value={chosen}
        onChange={onChange}
      />
      {picked.length > 0 ? (
        <section className="flex flex-col gap-2">
          <ul className="flex flex-col gap-2">
            {picked.map((workspace) => (
              <PolicyLine
                key={workspace.id}
                id={workspace.id}
                name={workspace.name}
                policy={before(workspace.id) ?? DEFAULT_POLICY}
                schedules={schedules}
                replaces={before(workspace.id) !== undefined}
                held={commandLineWaits(workspaces, workspace.id)}
              />
            ))}
          </ul>
          <p className="text-sm text-text-muted" data-testid="device-may-wait">
            <Trans id="device.may_wait">
              Posts may still wait for approval under the workspace's rules. A post over the daily limit waits
              for an Owner or an Admin.
            </Trans>
          </p>
          <p className="text-sm text-text-muted">
            <Trans id="device.policy_owner">An Owner or an Admin can change that under Agents.</Trans>
          </p>
        </section>
      ) : null}
      <Reached
        rows={reached.filter((row) => !chosen.includes(row.workspace_id))}
        schedules={schedules}
        workspaces={workspaces}
      />
    </>
  );
}
