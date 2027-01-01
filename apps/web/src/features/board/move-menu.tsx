import { Trans, useLingui } from "@lingui/react/macro";
import type { BoardColumn } from "@shoutory/core/board";
import { useState } from "react";
import { Menu, MenuItem, MenuTrigger, Popover } from "react-aria-components";
import { Button } from "../../ui/button";
import { Dialog } from "../../ui/dialog";
import { isolate, SrName } from "../../ui/dir-text";
import { accepted, EffectButton, type Place, Refusal, useEffectCall } from "../posts/post-effects";
import type { Card } from "./board-data";
import { useColumnNames } from "./board-words";

interface Props {
  readonly ws: string;
  readonly card: Card;
  readonly name: string;
  readonly place: Place;
}

// What ends with the move, said before the person confirms: a post that waits for approval loses its request too.
function Impact({ card }: { card: Card }) {
  const inReview =
    card.approval !== undefined || card.targets.some((one) => one.schedule_state === "needs_approval");
  return inReview ? (
    <Trans id="board.move.impact_review">
      The approval request ends and the post becomes a draft. Nothing is deleted.
    </Trans>
  ) : (
    <Trans id="board.move.impact">
      The post is no longer scheduled and becomes a draft. You can schedule it again from the composer.
    </Trans>
  );
}

function MoveDialog({
  ws,
  card,
  place,
  move,
  onClose,
}: Props & { move: Card["moves"][number] | null; onClose: () => void }) {
  const call = useEffectCall(
    place,
    (post) =>
      post(accepted, `/api/v1/workspaces/${ws}/posts/${card.id}/unschedule`, {
        variant_ids: move?.variant_ids ?? [],
      }),
    <Trans id="board.move.done">Moved to Draft.</Trans>,
    onClose,
  );
  return (
    <Dialog
      role="alertdialog"
      isOpen={move !== null}
      locked={call.pending}
      onOpenChange={(open) => !open && !call.pending && onClose()}
      title={<Trans id="board.move.title">Move this post to Draft?</Trans>}
    >
      <p data-testid="board-move-impact">
        <Impact card={card} />
      </p>
      {call.failure ? <Refusal error={call.failure} place={place} /> : null}
      <div className="flex flex-wrap gap-3">
        <EffectButton rank="primary" call={call} testId="board-move-confirm">
          <Trans id="board.move.confirm">Move to Draft</Trans>
        </EffectButton>
        <Button data-testid="board-move-cancel" aria-disabled={call.pending} onPress={onClose}>
          <Trans id="board.move.cancel">Cancel</Trans>
        </Button>
      </div>
    </Dialog>
  );
}

/** The one way a card changes column from the board: the columns the server listed for it, and a confirm. */
export function MoveMenu(props: Props) {
  const { t } = useLingui();
  const names = useColumnNames();
  const [chosen, setChosen] = useState<BoardColumn | null>(null);
  const move = props.card.moves.find((one) => one.column === chosen) ?? null;
  return (
    <>
      <MenuTrigger>
        <Button data-testid="board-move">
          <Trans id="board.move.open">Move to</Trans>
          <SrName>{props.name}</SrName>
        </Button>
        <Popover className="rounded-md border border-border bg-surface shadow-lg">
          <Menu
            aria-label={t({ id: "board.move.menu", message: `Move ${isolate(props.name)} to` })}
            onAction={(key) => setChosen(String(key) as BoardColumn)}
            className="flex flex-col p-2 outline-none"
          >
            {props.card.moves.map((one) => (
              <MenuItem
                key={one.column}
                id={one.column}
                textValue={names[one.column]}
                data-testid={`board-move-${one.column}`}
                className="flex min-h-11 items-center rounded-sm px-3 text-md text-text outline-none data-[focused]:bg-surface-2"
              >
                {names[one.column]}
              </MenuItem>
            ))}
          </Menu>
        </Popover>
      </MenuTrigger>
      <MoveDialog {...props} move={move} onClose={() => setChosen(null)} />
    </>
  );
}
