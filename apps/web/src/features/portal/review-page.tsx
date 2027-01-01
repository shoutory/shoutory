import { Trans } from "@lingui/react/macro";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import { z } from "zod";
import { authCopy } from "../../auth/auth-copy";
import { AuthFrame, useActions } from "../../auth/auth-frame";
import { useInstanceMode } from "../../auth/instance-mode";
import { useMailedToken } from "../../auth/link-token";
import { ApiError, request } from "../../http/client";
import { Button } from "../../ui/button";
import { ErrorPanel } from "../../ui/error-panel";
import { LoadingStatus } from "../../ui/loading-status";

const pageSchema = z.object({ nonce: z.string() });
export const answerSchema = z.object({ state: z.enum(["opened", "dead", "consumed", "sent"]) });
const sessionSchema = z.object({ state: z.enum(["ready", "none"]) });

type Phase =
  "loading" | "ready" | "opened" | "dead" | "consumed" | "sent" | "wrong_device" | "stale" | "failed";

const post = (path: string, body: unknown) =>
  request(answerSchema, path, { method: "POST", body }).then((answer) => answer.state);

// The nonce the page was loaded with is sent back with the press, so a scanner that only fetches the link, or a
// request made from elsewhere, opens nothing. A person who waits past its life gets a fresh one with a reload.
function useReview(token: string | null) {
  const [phase, setPhase] = useState<Phase>("loading");
  const [nonce, setNonce] = useState("");
  const [remember, setRemember] = useState(false);
  const [noMail, setNoMail] = useState(false);
  const mode = useInstanceMode();
  const actions = useActions((error) => {
    if (error.details?.reason === "no_nonce") setPhase("stale");
    if (error.details?.reason === "mail_not_set_up") setNoMail(true);
  });
  const load = useCallback(async () => {
    setPhase("loading");
    try {
      if (token === null) {
        const session = await request(sessionSchema, "/api/portal/session");
        setPhase(session.state === "ready" ? "opened" : "wrong_device");
        return;
      }
      setNonce((await request(pageSchema, "/api/portal/page")).nonce);
      setPhase("ready");
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setPhase("failed");
    }
  }, [token]);
  useEffect(() => {
    void load();
  }, [load]);
  const open = () =>
    actions.run("open", async () => setPhase(await post("/api/portal/open", { token, nonce, remember })));
  const askForNewLink = () =>
    actions.run("new-link", async () => setPhase(await post("/api/portal/new-link", { token, nonce })));
  return { phase, remember, setRemember, actions, load, open, askForNewLink, noMail: noMail || !mode.mail };
}

type Review = ReturnType<typeof useReview>;

function Heading({ phase }: { phase: Phase }): ReactNode {
  if (phase === "opened") return <Trans id="portal.review.opened_title">Your review is open</Trans>;
  if (phase === "wrong_device") return <Trans id="portal.review.again_title">Open your link again</Trans>;
  if (phase === "ready" || phase === "loading")
    return <Trans id="portal.review.title">Open your review</Trans>;
  return <Trans id="portal.review.link_title">Your review link</Trans>;
}

// A new link goes out by mail, so with no mail server there is nothing to press: the team makes the link.
function NewLinkButton({ review }: { review: Review }) {
  const { actions } = review;
  if (review.noMail)
    return (
      <p>
        <Trans id="portal.review.ask_team">Ask the team that sent it for a new link.</Trans>
      </p>
    );
  return (
    <div>
      <Button
        rank="primary"
        busy={actions.busy === "new-link"}
        aria-disabled={actions.busy !== null || !actions.online}
        onPress={() => void review.askForNewLink()}
        data-testid="review-new-link"
      >
        <Trans id="portal.review.new_link">Request a new link</Trans>
      </Button>
    </div>
  );
}

function ReadyView({ review }: { review: Review }) {
  const { actions } = review;
  return (
    <div className="flex flex-col gap-5">
      <p>
        <Trans id="portal.review.ready_body">
          Opening works once. After you press the button, this device is the one that can read your review.
        </Trans>
      </p>
      <label className="flex min-h-6 pointer-coarse:min-h-11 items-center gap-3">
        <input
          type="checkbox"
          name="remember"
          checked={review.remember}
          onChange={(event) => review.setRemember(event.target.checked)}
          className="size-5"
        />
        <Trans id="portal.review.remember">Keep me signed in on this device</Trans>
      </label>
      <div>
        <Button
          rank="primary"
          busy={actions.busy === "open"}
          aria-disabled={actions.busy !== null || !actions.online}
          onPress={() => void review.open()}
          data-testid="review-open"
        >
          <Trans id="portal.review.open">Open your review</Trans>
        </Button>
      </div>
    </div>
  );
}

function Body({ review }: { review: Review }) {
  switch (review.phase) {
    case "loading":
      return (
        <LoadingStatus
          shape="detail"
          label={<Trans id="system.loading">Loading</Trans>}
          retry={() => void review.load()}
        />
      );
    case "ready":
      return <ReadyView review={review} />;
    case "opened":
      return (
        <div className="flex flex-col gap-3">
          <p role="status">
            <Trans id="portal.review.opened_body">Your review is open on this device.</Trans>
          </p>
          <Link
            to="/portal"
            data-testid="review-go"
            className="min-h-6 pointer-coarse:min-h-11 self-start text-link underline"
          >
            <Trans id="portal.review.go">See what is waiting for you</Trans>
          </Link>
        </div>
      );
    case "sent":
      return (
        <p role="status">
          <Trans id="portal.review.sent">
            If that link was ever valid, we sent a new one to the address it belongs to. Check your email.
          </Trans>
        </p>
      );
    case "wrong_device":
      return (
        <p>
          <Trans id="portal.review.again_body">
            This device has no open review. Open the link you were sent in this browser, or ask the person who
            sent it for a new one.
          </Trans>
        </p>
      );
    case "failed":
      return (
        <div className="flex flex-col gap-3">
          <p>
            <Trans id="portal.review.failed">We could not load this page. Try again.</Trans>
          </p>
          <div>
            <Button onPress={() => void review.load()}>
              <Trans id="portal.review.retry">Try again</Trans>
            </Button>
          </div>
        </div>
      );
    case "stale":
      return (
        <div className="flex flex-col gap-3">
          <p>
            <Trans id="portal.review.stale">This page was open too long. Load it again to continue.</Trans>
          </p>
          <div>
            <Button onPress={() => void review.load()}>
              <Trans id="portal.review.reload">Load again</Trans>
            </Button>
          </div>
        </div>
      );
    case "consumed":
      return (
        <div className="flex flex-col gap-5">
          <p data-testid="review-consumed">
            <Trans id="portal.review.consumed">This link was already opened on another device.</Trans>
          </p>
          <NewLinkButton review={review} />
        </div>
      );
    case "dead":
      return (
        <div className="flex flex-col gap-5">
          <p>
            {review.noMail ? (
              <Trans id="portal.review.dead_short">This link no longer works.</Trans>
            ) : (
              <Trans id="portal.review.dead">
                This link no longer works. Ask the person who sent it to send a new one.
              </Trans>
            )}
          </p>
          <NewLinkButton review={review} />
        </div>
      );
  }
}

// Both of these change what the page itself says, so no error panel repeats them.
function Failure({ error }: { error: ApiError }) {
  if (error.details?.reason === "no_nonce" || error.details?.reason === "mail_not_set_up") return null;
  if (error.code === "too_many_requests")
    return (
      <ErrorPanel
        focusOnMount
        error={error}
        what={<Trans id="portal.review.throttled.what">Too many tries</Trans>}
        meaning={
          <Trans id="portal.review.throttled.meaning">
            Wait a while, then try again. Nothing was changed.
          </Trans>
        }
      />
    );
  return <ErrorPanel focusOnMount error={error} {...authCopy("link", error)} />;
}

export function ReviewPage() {
  const token = useMailedToken();
  const review = useReview(token);
  return (
    <AuthFrame title={<Heading phase={review.phase} />} step={review.phase}>
      <Body review={review} />
      {review.actions.failure ? <Failure error={review.actions.failure} /> : null}
    </AuthFrame>
  );
}
