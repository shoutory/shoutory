import { Trans } from "@lingui/react/macro";
import { ROLE_PERMISSIONS } from "@shoutory/core/authz";
import { useEffect, useState } from "react";
import { Link } from "react-router";
import { z } from "zod";
import { request } from "../http/client";

const pageSchema = z.object({ data: z.array(z.unknown()) }).loose();

type Step = "channel" | "post";

// A step is unfinished while the server holds no channel, or no post, in the workspace: nothing is stored about the
// steps themselves. An answer that fails leaves the card out, never a guess.
function useUnfinishedSteps(ws: string): Step[] {
  const [steps, setSteps] = useState<Step[]>([]);
  useEffect(() => {
    let current = true;
    const base = `/api/v1/workspaces/${ws}`;
    Promise.all([
      request(pageSchema, `${base}/channels?limit=1`, { envelope: false }),
      request(pageSchema, `${base}/posts?limit=1`, { envelope: false }),
    ]).then(
      ([channels, posts]) => {
        if (!current) return;
        setSteps([
          ...(channels.data.length === 0 ? (["channel"] as const) : []),
          ...(posts.data.length === 0 ? (["post"] as const) : []),
        ]);
      },
      () => {
        if (current) setSteps([]);
      },
    );
    return () => {
      current = false;
    };
  }, [ws]);
  return steps;
}

// The post step is shown only to a role that may edit posts, by the same check that shows the navigation link.
export function UnfinishedSteps({ ws, role }: { ws: string; role: string }) {
  const permissions: Readonly<Record<string, readonly string[] | undefined>> = ROLE_PERMISSIONS;
  const canCompose = permissions[role]?.includes("posts.edit") ?? false;
  const steps = useUnfinishedSteps(ws).filter((step) => step === "channel" || canCompose);
  if (steps.length === 0) return null;
  return (
    <section data-testid="unfinished-steps" className="flex flex-col gap-2">
      <h2 className="font-heading text-lg">
        <Trans id="onboarding.unfinished.title">Finish setting up</Trans>
      </h2>
      <ul className="flex flex-col gap-1">
        {steps.map((step) => (
          <li key={step} data-testid="unfinished-step" data-step={step}>
            <Link
              to={step === "channel" ? `/w/${ws}/channels` : `/w/${ws}/posts/new`}
              className="inline-flex min-h-6 pointer-coarse:min-h-11 items-center text-link underline"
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
