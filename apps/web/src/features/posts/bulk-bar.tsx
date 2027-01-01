import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { z } from "zod";
import { useLoad } from "../../account/use-load";
import { formatNumber } from "../../i18n/i18n";
import { useOnline } from "../../shell/offline-banner";
import { Button } from "../../ui/button";
import { Dialog } from "../../ui/dialog";
import { isolate } from "../../ui/dir-text";
import { keepPlace } from "../../ui/keep-place";
import { useFormatPrefs } from "../../ui/localized";
import { Select } from "../../ui/select";
import { labelSchema } from "../labels/label-data";
import { BulkMove } from "./bulk-move";
import { BULK_MAX, type Bulk } from "./use-bulk";

const labelList = z.array(labelSchema);

// Why nothing can be sent for the choice as a whole.
function useStopped(count: number): string | undefined {
  const { t } = useLingui();
  const online = useOnline();
  if (!online) return t({ id: "auth.offline", message: "You are offline. This needs the server." });
  if (count > BULK_MAX) return t({ id: "posts.bulk.over", message: "Choose at most 100 posts at a time." });
  return undefined;
}

const offFor = (reason: string | undefined) => ({
  "aria-disabled": reason !== undefined,
  ...(reason === undefined ? {} : { reason }),
});

// Delete takes posts that never went out; for the others the way is on the post.
function useDeleteStopped(stopped: string | undefined, deletable: boolean): string | undefined {
  const { t } = useLingui();
  if (stopped !== undefined || deletable) return stopped;
  return t({
    id: "posts.bulk.none_deletable",
    message:
      "None of the chosen posts can be deleted here: each is published, or may be. Open a post and use “Delete from” to take it off a channel.",
  });
}

function LabelsFailed({ retry }: { retry: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      <p role="status" data-testid="bulk-label-failed">
        <Trans id="posts.bulk.labels_failed">We could not read the labels.</Trans>
      </p>
      <Button data-testid="bulk-label-retry" onPress={retry}>
        <Trans id="posts.retry">Try again</Trans>
      </Button>
    </div>
  );
}

function AddLabel({ ws, bulk, stopped }: { ws: string; bulk: Bulk; stopped: string | undefined }) {
  const { t } = useLingui();
  const labels = useLoad(labelList, `/api/v1/workspaces/${ws}/labels`);
  const [chosen, setChosen] = useState("");
  if (labels.state.status === "failed") return <LabelsFailed retry={labels.reload} />;
  if (labels.state.status !== "done" || labels.state.data.length === 0) return null;
  return (
    <div className="flex flex-wrap items-end gap-3">
      <Select
        testId="bulk-label"
        label={t({ id: "posts.bulk.label", message: "Label to add" })}
        value={chosen}
        onChange={setChosen}
        options={labels.state.data.map((one) => ({ value: one.id, label: isolate(one.name) }))}
      />
      <Button
        data-testid="bulk-label-add"
        busy={bulk.busy}
        {...offFor(
          stopped ??
            (chosen === ""
              ? t({ id: "posts.bulk.label_first", message: "Choose a label first." })
              : undefined),
        )}
        onPress={() => void bulk.label(chosen)}
      >
        <Trans id="posts.bulk.label_add">Add label</Trans>
      </Button>
    </div>
  );
}

function DeleteDialog({
  count,
  onConfirm,
  onClose,
}: {
  count: number;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const shown = formatNumber(count, useFormatPrefs());
  return (
    <Dialog
      isOpen
      role="alertdialog"
      onOpenChange={(open) => !open && onClose()}
      title={t({
        id: "posts.bulk.delete_title",
        message: plural(count, { one: "Delete 1 post?", other: `Delete ${shown} posts?` }),
      })}
    >
      <div data-testid="bulk-delete-impact" className="flex flex-col gap-3">
        <p>
          <Trans id="posts.bulk.delete_effect">
            Sends that have not gone out are cancelled. A post that is being published or is published stays.
          </Trans>
        </p>
        <p>
          <Trans id="posts.bulk.delete_undo">
            You have ten minutes to undo. An undo brings back drafts, and the times and queue slots that are
            still free. A post that needs approval asks for it again. Notices already sent stay.
          </Trans>
        </p>
      </div>
      <div className="flex flex-wrap justify-end gap-3">
        <Button onPress={onClose}>
          <Trans id="queues.impact.cancel">Cancel</Trans>
        </Button>
        <Button rank="danger" data-testid="bulk-delete-confirm" onPress={onConfirm}>
          <Trans id="posts.bulk.delete">Delete</Trans>
        </Button>
      </div>
    </Dialog>
  );
}

function Reset({ bulk }: { bulk: Bulk }) {
  const { t } = useLingui();
  const count = bulk.reset?.rows.length ?? 0;
  const shown = formatNumber(count, useFormatPrefs());
  if (count === 0) return null;
  return (
    <Button data-testid="bulk-confirm-reset" busy={bulk.busy} onPress={() => void bulk.confirmReset()}>
      {t({
        id: "posts.bulk.confirm_reset",
        message: plural(count, {
          one: "Move 1 post and ask for approval",
          other: `Move ${shown} posts and ask for approval`,
        }),
      })}
    </Button>
  );
}

export function BulkBar({ ws, bulk }: { ws: string; bulk: Bulk }) {
  const { t } = useLingui();
  const [asking, setAsking] = useState(false);
  const count = bulk.chosen.size;
  const shown = formatNumber(count, useFormatPrefs());
  const stopped = useStopped(count);
  const deleteStopped = useDeleteStopped(stopped, bulk.deletable);
  return (
    <>
      <Reset bulk={bulk} />
      {count === 0 ? null : (
        <section
          ref={keepPlace}
          data-testid="bulk-bar"
          aria-label={t({ id: "posts.bulk.bar", message: "Chosen posts" })}
          className="flex flex-col gap-3 rounded-md border border-border-control bg-surface p-4"
        >
          <p data-testid="bulk-count" role="status" className="font-medium">
            {t({
              id: "posts.bulk.count",
              message: plural(count, { one: "1 post chosen", other: `${shown} posts chosen` }),
            })}
          </p>
          <BulkMove bulk={bulk} stopped={stopped} />
          <AddLabel ws={ws} bulk={bulk} stopped={stopped} />
          <div className="flex flex-wrap gap-3">
            <Button
              rank="danger"
              data-testid="bulk-delete"
              {...offFor(deleteStopped)}
              onPress={() => setAsking(true)}
            >
              <Trans id="posts.bulk.delete">Delete</Trans>
            </Button>
            <Button
              data-testid="bulk-clear"
              onPress={() => {
                // The bar goes with this button, so the keyboard goes back to the first post that was chosen.
                const first = [...bulk.chosen][0];
                document.querySelector<HTMLElement>(`[data-post-id="${first}"] input`)?.focus();
                bulk.clear();
              }}
            >
              <Trans id="posts.bulk.clear">Clear the choice</Trans>
            </Button>
          </div>
        </section>
      )}
      {asking ? (
        <DeleteDialog
          count={count}
          onClose={() => setAsking(false)}
          onConfirm={() => {
            setAsking(false);
            void bulk.remove();
          }}
        />
      ) : null}
    </>
  );
}
