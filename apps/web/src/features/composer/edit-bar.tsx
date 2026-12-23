import { Trans, useLingui } from "@lingui/react/macro";
import { useCallback, useState } from "react";
import { useNavigate } from "react-router";
import { z } from "zod";
import { useActions } from "../../auth/auth-frame";
import { type ApiError, keyedPost } from "../../http/client";
import { Banner } from "../../ui/banner";
import { Button } from "../../ui/button";
import { ErrorPanel } from "../../ui/error-panel";
import { type Doc, type Issue, substitute, type Target, toDraft, variantKey } from "./composer-data";
import { useValues } from "./helpers/variables-context";
import { PublishRefusal } from "./publish-refusal";

const answerSchema = z.object({
  id: z.string(),
  operation_ids: z.array(z.string()),
  outcome: z.string().optional(),
});

const keyOf = (channelId: string, locale: string | null | undefined) =>
  variantKey({ channelId: channelId.toLowerCase(), locale: locale ?? null });

const editableKeys = (targets: readonly Target[]) =>
  new Set(
    targets
      .filter((target) => target.actions.includes("edit"))
      .map((target) => keyOf(target.channel_id, target.locale)),
  );

// The server refuses an edit that leaves a target out, so each one is sent. One that lists no edit goes as it was
// loaded, so the shared text and the variables cannot change it.
function editDraft(shown: Doc, loaded: Doc, editable: ReadonlySet<string>) {
  const now = new Map(toDraft(shown).variants.map((one) => [keyOf(one.channel_id, one.locale), one]));
  const variants = toDraft(loaded).variants.map((one) => {
    const key = keyOf(one.channel_id, one.locale);
    return (editable.has(key) ? now.get(key) : undefined) ?? one;
  });
  return { variants };
}

// What would be sent, whether it differs from what was loaded, and how many checks stand in the way.
function useEdit(props: EditProps) {
  const values = useValues();
  const editable = editableKeys(props.targets);
  const draftOf = (doc: Doc) => editDraft(doc, props.loaded, editable);
  const channels = new Set(
    props.targets
      .filter((target) => target.actions.includes("edit"))
      .map((target) => target.channel_id.toLowerCase()),
  );
  return {
    // The checks ran on the text with its variables written in, so that is the text the edit sends.
    sending: draftOf(substitute(props.doc, values)),
    changed: JSON.stringify(draftOf(props.doc)) !== JSON.stringify(draftOf(props.loaded)),
    blocking: props.issues.filter((issue) => channels.has(issue.channelId.toLowerCase())).length,
  };
}

export interface EditProps {
  workspace: string;
  postId: string;
  doc: Doc;
  loaded: Doc;
  targets: readonly Target[];
  issues: readonly Issue[];
  online: boolean;
  version: () => string | null;
  onDuplicate: () => void;
  onReload: () => void;
}

// Queued for the channels, or held until an approver agrees; nothing before an answer.
type Sent = "queued" | "waiting" | null;

function Answer({ sent, open }: { sent: Sent; open: () => void }) {
  if (sent === null) return null;
  return (
    <Banner tone="info" announce={false}>
      <div
        data-testid={sent === "waiting" ? "edit-waiting" : "edit-sent"}
        className="flex flex-wrap items-center gap-3"
      >
        {sent === "waiting" ? (
          <Trans id="composer.edit.waiting">
            Waiting for approval. The post stays as it was until an approver agrees.
          </Trans>
        ) : (
          <Trans id="composer.publish.sent">Sent to the queue</Trans>
        )}
        <Button data-testid="edit-open" onPress={open}>
          <Trans id="composer.publish.open">Open post</Trans>
        </Button>
      </div>
    </Banner>
  );
}

/** Sends a change to a post that is already live, as an edit of what each channel shows. */
export function EditBar(props: EditProps) {
  const { t } = useLingui();
  const navigate = useNavigate();
  const call = useActions();
  const [post] = useState(keyedPost);
  const [sent, setSent] = useState<Sent>(null);
  const { sending, changed, blocking } = useEdit(props);
  const reason = !props.online
    ? t({ id: "auth.offline", message: "You are offline. This needs the server." })
    : blocking > 0
      ? t({ id: "composer.publish.fix", message: `Fix ${blocking} problems in the checks first.` })
      : !changed
        ? t({ id: "composer.edit.unchanged", message: "There are no changes to send." })
        : null;
  const open = useCallback(
    () => void navigate(`/w/${props.workspace}/posts/${props.postId}`),
    [navigate, props],
  );
  const submit = () =>
    call.run("edit", async () => {
      const path = `/api/v1/workspaces/${props.workspace}/posts/${props.postId}/edit`;
      const headers = { "If-Match": `"${props.version()}"` };
      const done = await post(answerSchema, path, { draft: sending }, { headers });
      setSent(done.outcome === "needs_approval" ? "waiting" : "queued");
    });
  return (
    <section aria-labelledby="composer-edit" className="flex flex-col gap-4">
      <h2 id="composer-edit" className="font-heading text-xl">
        <Trans id="composer.edit.heading">Change a post that is live</Trans>
      </h2>
      <p>
        <Trans id="composer.edit.explain">
          Your change is sent to each channel as an edit. Until the channel confirms it, the post there stays
          as it was.
        </Trans>
      </p>
      <div role="status" data-testid="edit-live">
        <Answer sent={sent} open={open} />
      </div>
      {sent !== null ? null : (
        <div>
          <Button
            data-testid="edit-submit"
            busy={call.busy === "edit"}
            aria-disabled={reason !== null}
            {...(reason === null ? {} : { reason })}
            onPress={() => void submit()}
          >
            <Trans id="composer.edit.submit">Send the change</Trans>
          </Button>
        </div>
      )}
      <Failure props={props} error={call.failure} />
    </section>
  );
}

function Failure({ props, error }: { props: EditProps; error: ApiError | null }) {
  if (error === null) return null;
  if (error.code === "precondition_failed") {
    return (
      <div data-testid="edit-stale" className="flex flex-col items-start gap-3">
        <ErrorPanel
          error={error}
          what={<Trans id="composer.edit.stale.what">This post changed since you opened it</Trans>}
          meaning={
            <Trans id="composer.edit.stale.meaning">
              Nothing was sent. Reload to see the latest version.
            </Trans>
          }
        />
        <Button onPress={props.onReload}>
          <Trans id="composer.edit.reload">Reload</Trans>
        </Button>
      </div>
    );
  }
  return (
    <PublishRefusal
      testId="edit-failure"
      error={error}
      onEdit={props.onReload}
      onDuplicate={props.onDuplicate}
    />
  );
}
