import { Trans, useLingui } from "@lingui/react/macro";
import { type FormEvent, useId, useState } from "react";
import { Link, useParams } from "react-router";
import { z } from "zod";
import { useLoad } from "../account/use-load";
import { useInstanceMode } from "../auth/instance-mode";
import { ApiError, request } from "../http/client";
import { NotFoundPage } from "../pages/system-pages";
import { useNeedsServer, useOnline } from "../shell/offline-banner";
import { isUnknownWorkspace, useAiWriting, useShellData } from "../shell/shell-data";
import { Banner } from "../ui/banner";
import { Button } from "../ui/button";
import { ErrorPanel } from "../ui/error-panel";
import { LoadingStatus } from "../ui/loading-status";
import { Select } from "../ui/select";
import { Switch } from "../ui/switch";
import { TextField } from "../ui/text-field";
import {
  type Channel,
  type Group,
  offered,
  type Preferences,
  preferencesPath,
  preferencesSchema,
} from "./notification-data";
import { useGroupNames } from "./notification-names";
import { TargetsBlock } from "./notification-targets";

// T-05: what reaches a member, by which route, and when their digest is sent. A switch saves on its own and shows its
// new position only after the server answered.
function SaveFailure({ error }: { error: ApiError }) {
  return (
    <ErrorPanel
      focusOnMount
      error={error}
      what={<Trans id="settings.notifications.save.what">We could not save this setting</Trans>}
    />
  );
}

function ChannelSwitch({
  workspace,
  group,
  channel,
  label,
  value,
  fallback,
  offlineReasonId,
  onSaved,
  onFailed,
}: {
  workspace: string;
  group: Group;
  channel: Channel;
  label: string;
  value: boolean;
  fallback: boolean;
  offlineReasonId: string | undefined;
  onSaved: (enabled: boolean) => void;
  onFailed: (error: ApiError) => void;
}) {
  const defaultId = useId();
  const [busy, setBusy] = useState(false);
  const change = async (enabled: boolean) => {
    setBusy(true);
    try {
      await request(z.object({ enabled: z.boolean() }), preferencesPath(workspace), {
        method: "PUT",
        body: { event_group: group, channel, enabled },
      });
      onSaved(enabled);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      onFailed(error);
    }
    setBusy(false);
  };
  return (
    <>
      <Switch
        label={<span className="sr-only">{label}</span>}
        isSelected={value}
        onChange={change}
        busy={busy}
        busyText={<Trans id="settings.notifications.saving">Saving</Trans>}
        unavailable={offlineReasonId !== undefined}
        describedBy={offlineReasonId === undefined ? defaultId : `${defaultId} ${offlineReasonId}`}
      />
      <span id={defaultId} className="block text-xs text-text-muted">
        {fallback ? (
          <Trans id="settings.notifications.default.on">Default: on</Trans>
        ) : (
          <Trans id="settings.notifications.default.off">Default: off</Trans>
        )}
      </span>
    </>
  );
}

function Matrix({ workspace, initial }: { workspace: string; initial: Preferences["groups"] }) {
  const { t } = useLingui();
  const names = useGroupNames();
  const headingId = useId();
  const reasonId = useId();
  const needsServer = useNeedsServer();
  const offlineReason = "reason" in needsServer ? needsServer.reason : undefined;
  const [rows, setRows] = useState(initial);
  const aiWriting = useAiWriting(workspace);
  const [failure, setFailure] = useState<ApiError | null>(null);
  const channels: [Channel, string][] = [
    ["in_app", t({ id: "settings.notifications.channel.in_app", message: "In the app" })],
    ["email", t({ id: "settings.notifications.channel.email", message: "Email" })],
    ["digest", t({ id: "settings.notifications.channel.digest", message: "Digest" })],
  ];
  const saved = (group: Group, channel: Channel) => (enabled: boolean) => {
    setFailure(null);
    setRows(rows.map((row) => (row.event_group === group ? { ...row, [channel]: enabled } : row)));
  };
  return (
    <section className="flex flex-col gap-3" data-testid="notification-matrix">
      <h2 id={headingId} className="font-heading text-xl">
        <Trans id="settings.notifications.matrix.title">What reaches you</Trans>
      </h2>
      {offlineReason === undefined ? null : (
        <p id={reasonId} className="text-sm text-text-muted">
          {offlineReason}
        </p>
      )}
      <div className="relative overflow-x-auto" data-testid="notification-matrix-scroll">
        <table aria-labelledby={headingId} className="w-full text-start">
          <thead>
            <tr>
              <th scope="col" className="py-2 pe-4 text-start font-medium">
                <Trans id="settings.notifications.matrix.group">Event</Trans>
              </th>
              {channels.map(([channel, name]) => (
                <th key={channel} scope="col" className="py-2 pe-4 text-start font-medium">
                  {name}
                </th>
              ))}
              <th scope="col" className="py-2 text-start font-medium text-text-muted">
                <Trans id="settings.notifications.channel.push">Web push</Trans>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows
              .filter((row) => offered(row.event_group, aiWriting))
              .map((row) => (
                <tr
                  key={row.event_group}
                  data-testid={`group-${row.event_group}`}
                  className="border-t border-border"
                >
                  <th scope="row" className="py-2 pe-4 text-start font-normal">
                    {names[row.event_group]}
                  </th>
                  {channels.map(([channel, name]) => (
                    <td key={channel} className="py-2 pe-4">
                      <ChannelSwitch
                        workspace={workspace}
                        group={row.event_group}
                        channel={channel}
                        label={`${names[row.event_group]}: ${name}`}
                        value={row[channel]}
                        fallback={row[`default_${channel}`]}
                        offlineReasonId={offlineReason === undefined ? undefined : reasonId}
                        onSaved={saved(row.event_group, channel)}
                        onFailed={setFailure}
                      />
                    </td>
                  ))}
                  <td className="py-2 text-sm text-text-muted">
                    <Trans id="settings.notifications.push.later">Coming later</Trans>
                  </td>
                </tr>
              ))}
          </tbody>
        </table>
      </div>
      <p className="text-sm text-text-muted">
        <Trans id="settings.notifications.matrix.note">
          An event switched off in the app still counts for your digest.
        </Trans>
      </p>
      {failure === null ? null : <SaveFailure error={failure} />}
    </section>
  );
}

function DigestState({ state }: { state: Preferences["digest"]["last_state"] }) {
  if (state !== "failed") return null;
  return (
    <div role="status" data-testid="digest-failed" className="flex flex-col gap-1">
      <strong>
        <Trans id="settings.notifications.digest.failed.title">Digest not delivered</Trans>
      </strong>
      <p>
        <Trans id="settings.notifications.digest.failed.meaning">
          The last digest could not be sent after 3 attempts. The next one is sent at the usual time.
        </Trans>
      </p>
    </div>
  );
}

function useSchedule(workspace: string, digest: Preferences["digest"]) {
  const [frequency, setFrequency] = useState(digest.frequency ?? "daily");
  const [time, setTime] = useState(digest.local_time ?? "08:00");
  const [zone, setZone] = useState(digest.zone ?? "");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [failure, setFailure] = useState<ApiError | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setFailure(null);
    try {
      await request(z.object({ frequency: z.string() }), `${preferencesPath(workspace)}/digest-schedule`, {
        method: "PUT",
        body: { frequency, local_time: time, zone: zone.trim() === "" ? null : zone.trim() },
      });
      setDone(true);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setFailure(error);
    }
    setBusy(false);
  };
  const edit =
    <T,>(set: (value: T) => void) =>
    (value: T) => {
      set(value);
      setDone(false);
    };
  return { frequency, time, zone, busy, done, failure, submit, edit, setFrequency, setTime, setZone };
}

function Digest({ workspace, digest }: { workspace: string; digest: Preferences["digest"] }) {
  const { t } = useLingui();
  const online = useOnline();
  const form = useSchedule(workspace, digest);
  const at = form.time;
  const place = form.zone === "" ? digest.workspace_zone : form.zone;
  return (
    <form className="flex max-w-md flex-col gap-4" onSubmit={form.submit} data-testid="digest-block">
      <h2 className="font-heading text-xl">
        <Trans id="settings.notifications.digest.title">Digest</Trans>
      </h2>
      <p className="text-text-muted">
        <Trans id="settings.notifications.digest.intro">
          One email with what you did not read, sent at this time. Choose the events in the Digest column
          above. A period with nothing new sends nothing.
        </Trans>
      </p>
      <Select
        label={t({ id: "settings.notifications.digest.frequency", message: "How often" })}
        testId="digest-frequency"
        value={form.frequency}
        onChange={form.edit((value: string) => form.setFrequency(value === "weekly" ? "weekly" : "daily"))}
        options={[
          { value: "daily", label: t({ id: "settings.notifications.digest.daily", message: "Every day" }) },
          {
            value: "weekly",
            label: t({ id: "settings.notifications.digest.weekly", message: "Every Monday" }),
          },
        ]}
      />
      <TextField
        label={t({ id: "settings.notifications.digest.time", message: "Local time (24 hours)" })}
        testId="digest-time"
        type="time"
        value={form.time}
        onChange={form.edit(form.setTime)}
        ltr
      />
      <TextField
        label={t({ id: "settings.notifications.digest.zone", message: "Time zone (empty: the workspace's)" })}
        testId="digest-zone"
        placeholder={t({ id: "settings.ph.zone", message: "Asia/Riyadh" })}
        value={form.zone}
        onChange={form.edit(form.setZone)}
        ltr
      />
      <p className="text-sm text-text-muted" data-testid="digest-summary">
        <Trans id="settings.notifications.digest.summary">
          Sent at {at}, {place}.
        </Trans>
      </p>
      <Button
        type="submit"
        data-testid="digest-save"
        busy={form.busy}
        aria-disabled={!online || form.busy}
        {...(online
          ? {}
          : { reason: t({ id: "auth.offline", message: "You are offline. This needs the server." }) })}
      >
        <Trans id="settings.notifications.digest.save">Save schedule</Trans>
      </Button>
      <div role="status" aria-live="polite" data-testid="digest-saved">
        {form.done ? <Trans id="settings.notifications.digest.saved">Schedule saved.</Trans> : null}
      </div>
      {form.failure === null ? null : <SaveFailure error={form.failure} />}
      <DigestState state={digest.last_state} />
    </form>
  );
}

/** The way to this screen from the Settings page and from the list of notifications, which have no rail link for it. */
export function NotificationSettingsLink({ workspace }: { workspace: string }) {
  return (
    <Link
      to={`/w/${workspace}/settings/notifications`}
      data-testid="notification-settings-link"
      className="inline-flex min-h-6 w-fit pointer-coarse:min-h-11 items-center underline underline-offset-2"
    >
      <Trans id="settings.notifications.link">Notification settings</Trans>
    </Link>
  );
}

// The choices are still saved: they apply as soon as mail is set up.
function NoMailNote({ mail }: { mail: boolean }) {
  if (mail) return null;
  return (
    <div data-testid="mail-not-set-up">
      <Banner tone="attention">
        <Trans id="settings.notifications.mail_off">
          Mail is not set up on this server, so email notices and the digest are not sent. Ask the person who
          runs it to set up mail.
        </Trans>
      </Banner>
    </div>
  );
}

function NotificationsSettings({
  workspace,
  initial,
  mail,
}: {
  workspace: string;
  initial: Preferences;
  mail: boolean;
}) {
  return (
    <section className="flex flex-col gap-8" data-testid="notifications-settings">
      <h1 className="font-heading text-2xl">
        <Trans id="settings.notifications.title">Notifications</Trans>
      </h1>
      <NoMailNote mail={mail} />
      <Matrix workspace={workspace} initial={initial.groups} />
      <Digest workspace={workspace} digest={initial.digest} />
      <TargetsBlock workspace={workspace} kinds={initial.target_kinds} zone={initial.digest.workspace_zone} />
    </section>
  );
}

export function NotificationsSettingsPage() {
  const { ws = "" } = useParams();
  const shell = useShellData();
  const loaded = useLoad(preferencesSchema, preferencesPath(ws));
  const { mail, waiting } = useInstanceMode();
  if (isUnknownWorkspace(shell, ws)) return <NotFoundPage />;
  if (loaded.state.status === "failed") {
    return (
      <ErrorPanel
        focusOnMount
        error={loaded.state.error}
        what={
          <Trans id="settings.notifications.load.what">We could not load your notification settings</Trans>
        }
        onRetry={loaded.reload}
      />
    );
  }
  // The note about mail sits above the choices, so it has to be known before they are shown.
  if (loaded.state.status === "loading" || waiting) {
    return (
      <LoadingStatus
        shape="form"
        label={<Trans id="settings.notifications.loading">Loading your notification settings</Trans>}
        retry={loaded.reload}
        reserve="min-h-24"
      />
    );
  }
  return <NotificationsSettings workspace={ws} initial={loaded.state.data} mail={mail} />;
}
