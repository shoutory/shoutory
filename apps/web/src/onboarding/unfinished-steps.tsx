import { Trans } from "@lingui/react/macro";
import { Link } from "react-router";
import { type ZodType, z } from "zod";
import { useLoad } from "../account/use-load";
import { request } from "../http/client";
import { buttonLook } from "../ui/button";
import { ErrorPanel } from "../ui/error-panel";
import { LoadingStatus } from "../ui/loading-status";

// Null stands for a list the role may not read, which is never asked for.
const pageSchema = z
  .object({ data: z.array(z.unknown()) })
  .loose()
  .nullable();
const readPage = <T,>(schema: ZodType<T>, path: string) => request(schema, path, { envelope: false });
const notAsked = <T,>(schema: ZodType<T>) => Promise.resolve(schema.parse(null));

type Step = "channel" | "post";

const Title = () => (
  <h2 className="font-heading text-lg">
    <Trans id="onboarding.unfinished.title">Finish setting up</Trans>
  </h2>
);

// A step is unfinished while the server holds no channel, or no post, in the workspace: nothing is stored about the
// steps themselves. A read that fails shows no step, never a guess. The channel step is read and shown only to a role
// that may connect a channel, and the post step only to one that may edit posts.
export function useUnfinishedSteps(ws: string, permissions: readonly string[]) {
  const base = `/api/v1/workspaces/${ws}`;
  const mayChannel = permissions.includes("channels.view") && permissions.includes("channels.manage");
  const mayPost = permissions.includes("posts.edit");
  const channels = useLoad(pageSchema, `${base}/channels?limit=1`, 0, mayChannel ? readPage : notAsked);
  const posts = useLoad(pageSchema, `${base}/posts?limit=1`, 0, mayPost ? readPage : notAsked);
  const retry = () => {
    channels.reload();
    posts.reload();
  };
  const failure =
    channels.state.status === "failed"
      ? channels.state.error
      : posts.state.status === "failed"
        ? posts.state.error
        : null;
  const loading = channels.state.status !== "done" || posts.state.status !== "done";
  const steps: Step[] =
    channels.state.status === "done" && posts.state.status === "done"
      ? [
          ...(channels.state.data?.data.length === 0 ? (["channel"] as const) : []),
          ...(posts.state.data?.data.length === 0 ? (["post"] as const) : []),
        ]
      : [];
  return { allowed: mayChannel || mayPost, failure, loading, steps, retry };
}

// Connecting a channel is what everything else waits on, so that step is the page's one primary act.
const LOOKS = {
  channel: `${buttonLook("primary")} w-fit`,
  post: "inline-flex min-h-6 pointer-coarse:min-h-11 items-center link-alone",
};

export function UnfinishedSteps({ ws, setup }: { ws: string; setup: ReturnType<typeof useUnfinishedSteps> }) {
  const { allowed, failure, loading, steps, retry } = setup;
  if (!allowed) return null;
  if (failure) {
    return (
      <section data-testid="unfinished-steps" className="flex flex-col gap-2">
        <Title />
        <ErrorPanel
          what={<Trans id="onboarding.unfinished.failed">We could not check what is left to set up</Trans>}
          error={failure}
          onRetry={retry}
        />
      </section>
    );
  }
  if (loading) {
    return <LoadingStatus shape="detail" label={<Trans id="system.loading">Loading</Trans>} retry={retry} />;
  }
  if (steps.length === 0) return null;
  return (
    <section data-testid="unfinished-steps" className="flex flex-col gap-2">
      <Title />
      <ul className="flex flex-col gap-1">
        {steps.map((step) => (
          <li key={step} data-testid="unfinished-step" data-step={step}>
            <Link
              to={step === "channel" ? `/w/${ws}/channels` : `/w/${ws}/posts/new`}
              className={LOOKS[step]}
            >
              {step === "channel" ? (
                <Trans id="onboarding.unfinished.channel">Connect your first channel</Trans>
              ) : (
                <Trans id="onboarding.unfinished.post">Write your first post</Trans>
              )}
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
