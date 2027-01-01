import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { LIST_BOUND } from "@shoutory/core/channels/disconnect";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { z } from "zod";
import { readZone } from "../../account/prefs";
import { useAction } from "../../auth/auth-frame";
import { useStepUp } from "../../auth/step-up";
import { ApiError, keyedPost, request } from "../../http/client";
import { formatNumber } from "../../i18n/i18n";
import { useSignIn } from "../../session/use-sign-in";
import { Button } from "../../ui/button";
import { Dialog } from "../../ui/dialog";
import { DirText } from "../../ui/dir-text";
import { ErrorPanel } from "../../ui/error-panel";
import { keepPlace } from "../../ui/keep-place";
import { LoadingStatus } from "../../ui/loading-status";
import { LocalizedDateTime, useFormatPrefs } from "../../ui/localized";
import { hasNoPassword, NoPassword } from "../../ui/no-password";
import { wordOf } from "../posts/post-facts";
import { TargetLabel } from "../posts/post-words";
import { dateOf } from "./channel-facts";

const blockingSchema = z.object({
  id: z.string(),
  state: z.string(),
  postId: z.string(),
  channelName: z.string(),
});
type Blocking = z.infer<typeof blockingSchema>;
// The refusal names the same facts in the API's other spelling.
const refusedItem = z
  .object({ id: z.string(), state: z.string(), post_id: z.string(), channel_name: z.string() })
  .transform(
    (item): Blocking => ({
      id: item.id,
      state: item.state,
      postId: item.post_id,
      channelName: item.channel_name,
    }),
  );

export const impactSchema = z.object({
  scheduled: z.array(
    z.object({
      variantId: z.string(),
      postId: z.string(),
      dueAt: z.string().nullable(),
      excerpt: z.string().nullish(),
    }),
  ),
  blocking: z.array(blockingSchema),
  queues: z.array(z.object({ id: z.string(), name: z.string() })),
  recurrences: z.array(z.object({ id: z.string(), name: z.string() })),
  truncated: z.boolean(),
  revokeSupported: z.boolean(),
  canDisconnect: z.boolean(),
});
type Impact = z.infer<typeof impactSchema>;

const answerSchema = z.object({
  connection_state: z.string(),
  reconnect_deadline: z.string().nullable(),
  revoke: z.enum(["done", "failed", "unsupported"]),
});
type Answer = z.infer<typeof answerSchema>;
type Revoke = Answer["revoke"];

type Refused = "forbidden" | "step_up" | "unconfirmed";
type Step =
  | { name: "loading" }
  | { name: "unreadable"; error: ApiError }
  | { name: "ready"; impact: Impact }
  | { name: "waiting"; items: Blocking[]; truncated: boolean }
  | { name: "refused"; why: Refused }
  | { name: "refused"; why: "no_password"; error: ApiError }
  | { name: "done"; answer: Answer };

const SHOWN_AT_FIRST = 5;

function useImpact(
  base: string,
  open: boolean,
  set: (step: Step) => void,
  setRevokeSupported: (supported: boolean) => void,
) {
  const [attempt, setAttempt] = useState(0);
  const expired = useSignIn();
  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` is the read-again counter; `expired` follows the location.
  useEffect(() => {
    if (!open) return;
    let live = true;
    set({ name: "loading" });
    request(impactSchema, `${base}/disconnect-impact`).then(
      (impact) => {
        if (!live) return;
        setRevokeSupported(impact.revokeSupported);
        set(
          impact.canDisconnect
            ? { name: "ready", impact }
            : { name: "waiting", items: impact.blocking, truncated: impact.truncated },
        );
      },
      (error: unknown) => {
        if (!(error instanceof ApiError)) throw error;
        if (!live) return;
        if (error.state === "session_expired") expired();
        else set({ name: "unreadable", error });
      },
    );
    return () => {
      live = false;
    };
  }, [base, open, attempt]);
  return () => setAttempt((now) => now + 1);
}

function useDisconnect(base: string, set: (step: Step) => void) {
  const stepUp = useStepUp();
  const expired = useSignIn();
  // One key per disconnect: the repeat after the password check and a retry after a lost answer share it.
  const [post] = useState(keyedPost);
  return useAction(
    async () => {
      const answer = await stepUp(() => post(answerSchema, `${base}/disconnect`, {}));
      set(
        answer.connection_state === "disconnected"
          ? { name: "done", answer }
          : { name: "refused", why: "unconfirmed" },
      );
    },
    (error) => {
      if (error.state === "session_expired") return expired();
      if (error.details?.reason === "channel_busy") {
        const items = (error.lists?.blocking ?? []).flatMap((one) => {
          const parsed = refusedItem.safeParse(one);
          return parsed.success ? [parsed.data] : [];
        });
        return set({ name: "waiting", items, truncated: error.flags?.truncated === true });
      }
      if (hasNoPassword(error)) return set({ name: "refused", why: "no_password", error });
      if (error.code === "step_up_required") return set({ name: "refused", why: "step_up" });
      set({ name: "refused", why: error.state === "forbidden" ? "forbidden" : "unconfirmed" });
    },
  );
}

function Scheduled({ ws, impact }: { ws: string; impact: Impact }) {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  const [all, setAll] = useState(false);
  const count = impact.scheduled.length;
  const shown = formatNumber(count, prefs);
  const rows = all ? impact.scheduled : impact.scheduled.slice(0, SHOWN_AT_FIRST);
  return (
    <div className="flex flex-col gap-2">
      <p data-testid="disconnect-count">
        {t({
          id: "channels.disconnect.scheduled",
          message: plural(count, {
            0: "No posts are scheduled for this channel.",
            one: "1 post is scheduled for this channel.",
            other: `${shown} posts are scheduled for this channel.`,
          }),
        })}
      </p>
      <ul className="flex flex-col gap-1">
        {rows.map((row) => {
          const due = dateOf(row.dueAt);
          return (
            <li key={row.variantId}>
              <Link
                to={`/w/${ws}/posts/${row.postId}`}
                className="inline-flex min-h-6 pointer-coarse:min-h-11 items-center link-alone"
              >
                {due === null ? (
                  <Trans id="channels.disconnect.post_no_time">Post with no time set</Trans>
                ) : (
                  <Trans id="channels.disconnect.post_due">
                    Post due <LocalizedDateTime value={due} timeZone={readZone()} />
                  </Trans>
                )}
              </Link>
              {row.excerpt ? (
                <p dir="auto" className="line-clamp-2 break-words text-text-muted">
                  {row.excerpt}
                </p>
              ) : null}
            </li>
          );
        })}
      </ul>
      {count > SHOWN_AT_FIRST && !all ? (
        <div ref={keepPlace}>
          <Button data-testid="disconnect-show-all" onPress={() => setAll(true)}>
            <Trans id="channels.disconnect.show_all">Show all posts</Trans>
          </Button>
        </div>
      ) : null}
      <QueuesUsing ws={ws} queues={impact.queues} />
      <RecurrencesUsing ws={ws} rules={impact.recurrences} />
      {impact.truncated ? <Truncated /> : null}
    </div>
  );
}

// The queues that serve the channel keep it: they hold their posts while it is disconnected and resume on reconnect.
function QueuesUsing({ ws, queues }: { ws: string; queues: Impact["queues"] }) {
  if (queues.length === 0) return null;
  return (
    <div data-testid="disconnect-queues" className="flex flex-col gap-2">
      <p>
        <Trans id="channels.disconnect.queues">This channel is used by these queues:</Trans>
      </p>
      <ul className="flex flex-col gap-1">
        {queues.map((queue) => (
          <li key={queue.id}>
            <Link
              to={`/w/${ws}/queues`}
              className="inline-flex min-h-6 pointer-coarse:min-h-11 items-center link-alone"
            >
              <DirText>{queue.name}</DirText>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

// A recurring post that uses the channel stops itself while the channel is not connected and says why; the member resumes it
// after reconnecting.
function RecurrencesUsing({ ws, rules }: { ws: string; rules: Impact["recurrences"] }) {
  if (rules.length === 0) return null;
  return (
    <div data-testid="disconnect-recurrences" className="flex flex-col gap-2">
      <p>
        <Trans id="channels.disconnect.recurrences">These recurring posts use this channel:</Trans>
      </p>
      <ul className="flex flex-col gap-1">
        {rules.map((rule) => (
          <li key={rule.id}>
            <Link
              to={`/w/${ws}/recurring`}
              className="inline-flex min-h-6 pointer-coarse:min-h-11 items-center link-alone"
            >
              <DirText>{rule.name}</DirText>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Truncated() {
  const shown = formatNumber(LIST_BOUND, useFormatPrefs());
  return (
    <p data-testid="disconnect-truncated" className="text-sm">
      <Trans id="channels.disconnect.truncated">Only the first {shown} are listed.</Trans>
    </p>
  );
}

const quiet = {
  scheduleState: "in_progress",
  presence: "present",
  publishedAt: null,
  kind: null,
  reason: null,
  effect: null,
  partIndex: 0,
  outcome: null,
  holdReason: null,
  dueAt: null,
} as const;

function Waiting({
  ws,
  items,
  truncated,
  provider,
}: {
  ws: string;
  items: Blocking[];
  truncated: boolean;
  provider: string;
}) {
  const { t } = useLingui();
  const count = items.length;
  const shown = formatNumber(count, useFormatPrefs());
  return (
    <div data-testid="disconnect-waiting" className="flex flex-col items-start gap-2">
      <p role="alert">
        {t({
          id: "channels.disconnect.waiting",
          message: plural(count, {
            one: "Disconnect waits while 1 post is being sent",
            other: `Disconnect waits while ${shown} posts are being sent`,
          }),
        })}
      </p>
      <p>
        <Trans id="channels.disconnect.waiting_hint">Wait for these to finish or resolve them.</Trans>
      </p>
      <ul data-testid="disconnect-blocking" className="flex flex-col gap-1">
        {items.map((item) => (
          <li key={item.id}>
            <Link
              to={`/w/${ws}/posts/${item.postId}`}
              className="inline-flex min-h-6 pointer-coarse:min-h-11 items-center gap-2 link-alone"
            >
              <DirText>{item.channelName}</DirText>
              {": "}
              <TargetLabel
                word={wordOf({ ...quiet, state: item.state })}
                provider={provider}
                channel={item.channelName}
              />
            </Link>
          </li>
        ))}
      </ul>
      {truncated ? <Truncated /> : null}
      <Link
        to={`/w/${ws}/posts`}
        className="inline-flex min-h-6 pointer-coarse:min-h-11 items-center link-alone"
      >
        <Trans id="channels.disconnect.open_posts">Open posts</Trans>
      </Link>
    </div>
  );
}

function Promises({ provider, revokeSupported }: { provider: string; revokeSupported: boolean }) {
  const platform = <DirText>{provider}</DirText>;
  return (
    <>
      <p>
        <Trans id="channels.disconnect.window">
          You can reconnect for 30 days. Posts waiting for this channel are held, not deleted. Once you
          reconnect, those whose time has not come go out at their time, and those whose time passes meanwhile
          wait for your answer. After 30 days they become drafts. Your data is kept.
        </Trans>
      </p>
      <p>
        {revokeSupported ? (
          <Trans id="channels.disconnect.revoke_preview">
            We will also ask {platform} to end this access.
          </Trans>
        ) : (
          <Trans id="channels.disconnect.revoke_none_preview">
            {platform} gives Shoutory no way to end this access. After you disconnect, remove Shoutory's
            access in your account settings on {platform}.
          </Trans>
        )}
      </p>
    </>
  );
}

const REFUSED_WORDS: Record<Refused, ReactNode> = {
  forbidden: (
    <Trans id="channels.disconnect.forbidden">
      You cannot disconnect channels in this workspace. Ask an owner or admin of this workspace.
    </Trans>
  ),
  step_up: (
    <Trans id="channels.disconnect.step_up">
      Disconnecting needs your password again. Nothing was changed.
    </Trans>
  ),
  unconfirmed: (
    <Trans id="channels.disconnect.unconfirmed">
      We could not confirm that the channel was disconnected. Reload the page to see its state before you try
      again.
    </Trans>
  ),
};

function RevokeLine({ revoke, provider }: { revoke: Revoke; provider: string }) {
  return (
    <p data-testid="disconnect-revoke" data-revoke={revoke}>
      {revoke === "done" ? (
        <Trans id="channels.disconnect.revoke_done">
          The platform confirmed that Shoutory's access was removed.
        </Trans>
      ) : null}
      {revoke === "failed" ? (
        <Trans id="channels.disconnect.revoke_failed">
          The platform did not confirm that Shoutory's access was removed. Shoutory's own copy is deleted.
          Remove Shoutory's access in your account settings on <DirText>{provider}</DirText>.
        </Trans>
      ) : null}
      {revoke === "unsupported" ? (
        <Trans id="channels.disconnect.revoke_unsupported">
          <DirText>{provider}</DirText> gives Shoutory no way to remove access. Shoutory's own copy is
          deleted. Remove Shoutory's access in your account settings on <DirText>{provider}</DirText>.
        </Trans>
      ) : null}
    </p>
  );
}

function Done({ answer, provider, onClose }: { answer: Answer; provider: string; onClose: () => void }) {
  const deadline = dateOf(answer.reconnect_deadline);
  return (
    <>
      <p data-testid="disconnect-done" role="status" className="font-medium">
        <Trans id="channels.disconnect.done">Disconnected</Trans>
      </p>
      <RevokeLine revoke={answer.revoke} provider={provider} />
      {deadline === null ? null : (
        <p>
          <Trans id="channels.hub.deadline">
            Reconnect by <LocalizedDateTime value={deadline} timeZone={readZone()} />
          </Trans>
        </p>
      )}
      <div>
        <Button data-testid="disconnect-close" onPress={onClose}>
          <Trans id="channels.disconnect.close">Close</Trans>
        </Button>
      </div>
    </>
  );
}

interface Props {
  ws: string;
  base: string;
  provider: string;
  /** Called after a finished disconnect is closed, so the page reads the channel again. */
  onDone: () => void;
}

function Content(
  props: Props & { step: Step; revokeSupported: boolean; busy: boolean; online: boolean } & Handlers,
) {
  const { step, ws } = props;
  const { t } = useLingui();
  if (step.name === "loading") {
    return (
      <LoadingStatus
        shape="rows"
        label={<Trans id="channels.disconnect.loading">Checking what this channel is used for</Trans>}
        retry={props.onRetry}
      />
    );
  }
  if (step.name === "unreadable") {
    return (
      <div className="flex flex-col items-start gap-3">
        <ErrorPanel
          what={
            <Trans id="channels.disconnect.unreadable.what">
              We could not check what this channel is used for
            </Trans>
          }
          error={step.error}
        />
        <Button data-testid="disconnect-retry" onPress={props.onRetry}>
          <Trans id="channels.hub.retry">Try again</Trans>
        </Button>
      </div>
    );
  }
  if (step.name === "done")
    return <Done answer={step.answer} provider={props.provider} onClose={props.onClose} />;
  if (step.name === "waiting") {
    return <Waiting ws={ws} items={step.items} truncated={step.truncated} provider={props.provider} />;
  }
  const offline = t({ id: "auth.offline", message: "You are offline. This needs the server." });
  return (
    <>
      {step.name === "ready" ? <Scheduled ws={ws} impact={step.impact} /> : null}
      <Promises provider={props.provider} revokeSupported={props.revokeSupported} />
      {step.name === "refused" ? (
        <p data-testid="disconnect-refused" data-why={step.why} role="alert">
          {step.why === "no_password" ? <NoPassword error={step.error} /> : REFUSED_WORDS[step.why]}
        </p>
      ) : null}
      <Button
        rank="primary"
        data-testid="disconnect-confirm"
        busy={props.busy}
        aria-disabled={props.busy || !props.online}
        {...(props.online ? {} : { reason: offline })}
        onPress={props.onConfirm}
      >
        <Trans id="channels.disconnect.confirm">Disconnect</Trans>
      </Button>
    </>
  );
}

interface Handlers {
  onRetry: () => void;
  onClose: () => void;
  onConfirm: () => void;
}

export function DisconnectButton(props: Props) {
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<Step>({ name: "loading" });
  const trigger = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  const [revokeSupported, setRevokeSupported] = useState(true);
  const retry = useImpact(props.base, open, setStep, setRevokeSupported);
  const disconnect = useDisconnect(props.base, setStep);
  // Closing returns focus to the button, also where the press did not focus it first.
  useEffect(() => {
    if (wasOpen.current && !open) trigger.current?.focus();
    wasOpen.current = open;
  }, [open]);
  const close = () => {
    const finished = step.name === "done";
    setOpen(false);
    if (finished) props.onDone();
  };
  return (
    <>
      <Button ref={trigger} data-testid="detail-disconnect" onPress={() => setOpen(true)}>
        <Trans id="channels.disconnect.open">Disconnect</Trans>
      </Button>
      <Dialog
        role="alertdialog"
        isOpen={open}
        locked={disconnect.pending}
        onOpenChange={(next) => !next && !disconnect.pending && close()}
        title={
          step.name === "done" ? (
            <Trans id="channels.disconnect.done_title">Channel disconnected</Trans>
          ) : (
            <Trans id="channels.disconnect.title">Disconnect this channel?</Trans>
          )
        }
      >
        <Content
          {...props}
          step={step}
          revokeSupported={revokeSupported}
          busy={disconnect.pending}
          online={disconnect.online}
          onRetry={retry}
          onClose={close}
          onConfirm={() => void disconnect.run()}
        />
        {step.name === "done" ? null : (
          <div>
            <Button aria-disabled={disconnect.pending} onPress={close}>
              <Trans id="channels.disconnect.cancel">Cancel</Trans>
            </Button>
          </div>
        )}
      </Dialog>
    </>
  );
}
