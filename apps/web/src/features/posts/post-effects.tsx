import { Trans, useLingui } from "@lingui/react/macro";
import { type ReactNode, useState } from "react";
import { Link, useNavigate } from "react-router";
import { z } from "zod";
import { useAction } from "../../auth/auth-frame";
import { type ApiError, keyedPost } from "../../http/client";
import { useSignIn } from "../../session/use-sign-in";
import { Button, type ButtonRank } from "../../ui/button";
import { ErrorPanel } from "../../ui/error-panel";
import { type PostRefusal, refusalWords } from "./post-words";

export const accepted = z.looseObject({});
/** What the server answers to a copy: the new post, and the channels it left out. */
export const duplicated = z.object({
  id: z.string(),
  dropped: z.array(z.string()),
  /** Channels left out because they have the post, may have it, or will get it. */
  not_repeated: z.array(z.string()).optional(),
});

/** What a copy left out, as the copy's page reads it from the router. */
export const leftOutOf = ({ dropped, not_repeated }: z.infer<typeof duplicated>) =>
  not_repeated?.length ? { dropped, not_repeated } : { dropped };

export interface Place {
  readonly ws: string;
  readonly postId: string;
  /** The post's current version as of the last read: the version a delete or an edit is checked against. */
  readonly version: string;
  /** Reads the post again after an effect, so the rows show what the server now says. */
  readonly refresh: () => void;
  /** Puts the result of an action into the page's live region. */
  readonly say: (result: ReactNode) => void;
  /** Called when an action of the row succeeded, so focus can move off a button that is about to go away. */
  readonly settled?: () => void;
}

// One call that does something: a key for each press (kept only for a retry after a lost answer), the post read again
// after it, and a refusal that says the state moved on read again too. A second press while it runs is ignored by
// `useAction`.
export function useEffectCall(
  place: Place,
  run: (post: ReturnType<typeof keyedPost>) => Promise<unknown>,
  said?: ReactNode,
  after?: () => void,
) {
  const signIn = useSignIn();
  const [post] = useState(keyedPost);
  return useAction(
    async () => {
      await run(post);
      place.refresh();
      if (said !== undefined) place.say(said);
      place.settled?.();
      after?.();
    },
    (error) => {
      if (error.state === "session_expired") signIn();
      else if (error.status === 409 || error.status === 412 || error.status === 428) place.refresh();
    },
  );
}

function useOffline() {
  const { t } = useLingui();
  return t({ id: "auth.offline", message: "You are offline. This needs the server." });
}

interface EffectProps {
  readonly call: ReturnType<typeof useEffectCall>;
  readonly testId: string;
  readonly children: ReactNode;
  readonly rank?: ButtonRank;
}

export function EffectButton({ call, testId, children, rank = "quiet" }: EffectProps) {
  const offline = useOffline();
  return (
    <Button
      rank={rank}
      data-testid={testId}
      busy={call.pending}
      aria-disabled={call.pending || !call.online}
      {...(call.online ? {} : { reason: offline })}
      onPress={() => void call.run()}
    >
      {children}
    </Button>
  );
}

export const LINK =
  "inline-flex min-h-10 pointer-coarse:min-h-11 items-center rounded-md border border-border-control px-5 text-md text-link underline";

/** A refusal, with the next steps the server listed (copy to a draft, edit) beside it. */
export function Refusal({ error, place, words }: { error: ApiError; place: Place; words?: PostRefusal }) {
  const next = (error.lists?.actions ?? []).filter((one): one is string => typeof one === "string");
  const shown = words ?? refusalWords(error);
  return (
    <div data-testid="post-refusal" className="flex flex-col items-start gap-3">
      <ErrorPanel focusOnMount what={shown.what} meaning={shown.meaning} error={error} />
      {next.includes("duplicate") ? <DuplicateButton place={place} /> : null}
      {next.includes("edit") ? (
        <Link to={`/w/${place.ws}/posts/${place.postId}/edit`} className={LINK}>
          <Trans id="posts.action.edit">Edit</Trans>
        </Link>
      ) : null}
    </div>
  );
}

// The copy is made by the server from the current version; the new draft opens in the composer, which says once which
// channels the copy left out.
export function DuplicateButton({ place }: { place: Place }) {
  const navigate = useNavigate();
  const [post] = useState(keyedPost);
  const call = useAction(async () => {
    const path = `/api/v1/workspaces/${place.ws}/posts/${place.postId}/duplicate`;
    const copy = await post(duplicated, path, {});
    void navigate(`/w/${place.ws}/posts/${copy.id}/edit`, { state: leftOutOf(copy) });
  });
  return (
    <div className="flex flex-col items-start gap-3">
      <EffectButton call={call} testId="action-duplicate">
        <Trans id="posts.action.duplicate">Duplicate</Trans>
      </EffectButton>
      {call.failure ? <Refusal error={call.failure} place={place} /> : null}
    </div>
  );
}
