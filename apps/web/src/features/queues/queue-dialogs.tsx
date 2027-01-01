import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import type { z } from "zod";
import { useLoad } from "../../account/use-load";
import { formatDate, formatNumber } from "../../i18n/i18n";
import { Button } from "../../ui/button";
import { Dialog } from "../../ui/dialog";
import { useFormatPrefs } from "../../ui/localized";
import { Select } from "../../ui/select";
import { cityOf } from "../../zones/zone-picker";
import { instantOf, movable, type QueuedPost } from "./arrange";
import { freeSlotsSchema } from "./queue-data";

export const SLOT_WHEN = {
  weekday: "short",
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
} as const;

export function ResetDialog({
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
      title={<Trans id="queues.move.reset_title">Ask for approval?</Trans>}
    >
      <p data-testid="queue-confirm-text">
        {t({
          id: "queues.move.reset",
          message: plural(count, {
            one: "1 post will wait for approval before it publishes.",
            other: `${shown} posts will wait for approval before they publish.`,
          }),
        })}
      </p>
      <div className="flex flex-wrap justify-end gap-3">
        <Button onPress={onClose}>
          <Trans id="queues.impact.cancel">Cancel</Trans>
        </Button>
        <Button rank="primary" data-testid="queue-confirm" onPress={onConfirm}>
          <Trans id="queues.move.confirm">Move</Trans>
        </Button>
      </div>
    </Dialog>
  );
}

type FreeSlots = ReturnType<typeof useLoad<z.infer<typeof freeSlotsSchema>>>;

// The server refuses the read when no slot is free: that is an answer, and reading again would not change it.
const noneFree = (state: FreeSlots["state"]) =>
  state.status === "failed" && state.error.details?.reason === "no_free_slot";

function FreeStatus({ free }: { free: FreeSlots }) {
  const failed = free.state.status === "failed" && !noneFree(free.state);
  return (
    <div className="flex flex-wrap items-center gap-3">
      <p role="status" data-testid="queue-slot-free" className="text-sm text-text-muted">
        {free.state.status === "loading" ? (
          <Trans id="queues.slot.loading">Looking for free slots</Trans>
        ) : null}
        {failed ? <Trans id="queues.slot.failed">We could not read the free slots.</Trans> : null}
        {noneFree(free.state) ? <Trans id="queues.slot.none">No slot is free.</Trans> : null}
      </p>
      {failed ? (
        <Button data-testid="queue-slot-retry" onPress={free.reload}>
          <Trans id="queues.slot.retry">Try again</Trans>
        </Button>
      ) : null}
    </div>
  );
}

// The free slots come from the server; the slots of the other posts that can move are offered as an exchange.
export function SlotDialog({
  base,
  zone,
  posts,
  post,
  onChoose,
  onClose,
}: {
  base: string;
  zone: string;
  posts: readonly QueuedPost[];
  post: QueuedPost;
  onChoose: (slot: string) => void;
  onClose: () => void;
}) {
  const { t, i18n } = useLingui();
  const prefs = useFormatPrefs();
  const place = cityOf(zone, i18n.locale === "ar" ? "ar" : "en");
  const free = useLoad(freeSlotsSchema, `${base}/free-slots?post_id=${post.post_id}&limit=10`);
  const [chosen, setChosen] = useState("");
  const when = (slot: string) => formatDate(new Date(slot), prefs, zone, SLOT_WHEN);
  const exchanges = movable(posts).filter((one) => one.post_id !== post.post_id);
  const taken = new Set(posts.map((one) => instantOf(one.slot_at)));
  const open = free.state.status === "done" ? free.state.data.slots : [];
  const options = [
    ...exchanges.map((one) => {
      const [time, text] = [when(one.slot_at), one.excerpt ?? ""];
      return {
        value: one.slot_at,
        label: t({ id: "queues.slot.swap", message: `${time}, swap with ${text}` }),
      };
    }),
    ...open.filter((slot) => !taken.has(instantOf(slot))).map((slot) => ({ value: slot, label: when(slot) })),
  ];
  return (
    <Dialog
      isOpen
      onOpenChange={(isOpen) => !isOpen && onClose()}
      title={<Trans id="queues.slot.title">Move to a slot</Trans>}
    >
      <Select
        testId="queue-slot-choice"
        label={t({ id: "queues.slot.label", message: `Slot (${place})` })}
        value={chosen}
        onChange={setChosen}
        options={options}
      />
      <FreeStatus free={free} />
      <div className="flex flex-wrap justify-end gap-3">
        <Button onPress={onClose}>
          <Trans id="queues.impact.cancel">Cancel</Trans>
        </Button>
        <Button
          rank="primary"
          data-testid="queue-slot-confirm"
          aria-disabled={chosen === ""}
          reason={t({ id: "queues.slot.choose_first", message: "Choose a slot first." })}
          onPress={() => onChoose(chosen)}
        >
          <Trans id="queues.move.confirm">Move</Trans>
        </Button>
      </div>
    </Dialog>
  );
}
