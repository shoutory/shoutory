import { Trans, useLingui } from "@lingui/react/macro";
import { GridListItem } from "react-aria-components";
import { Link } from "react-router";
import { readZone } from "../../account/prefs";
import { CARD, CARD_OPENS } from "../../ui/card";
import { DirText, SrName } from "../../ui/dir-text";
import { LocalizedDateTime, LocalizedNumber } from "../../ui/localized";
import { TagRow } from "../../ui/tag";
import { reasonWords } from "../calendar/move-reason";
import { dateOf } from "../channels/channel-facts";
import { LabelChip } from "../labels/label-chip";
import { LINK, type Place } from "../posts/post-effects";
import type { HeadlineKey } from "../posts/post-facts";
import { HeadlineTag } from "../posts/post-tags";
import type { Card } from "./board-data";
import { useStatusWord } from "./board-words";
import { MoveMenu } from "./move-menu";
import { WithdrawButton } from "./withdraw-button";

function Approval({ card }: { card: Card }) {
  const { approval } = card;
  if (!approval) return null;
  return (
    <p data-testid="board-approval" className="flex flex-wrap gap-x-3 text-sm">
      <span>
        <Trans id="board.approval.step">
          Step <LocalizedNumber value={approval.step} /> of <LocalizedNumber value={approval.step_count} />
        </Trans>
      </span>
      {approval.stale ? (
        <span data-testid="board-stale" className="font-medium text-danger">
          <Trans id="board.approval.stale">Changed since it was sent</Trans>
        </span>
      ) : null}
    </p>
  );
}

function When({ card, readAt }: { card: Card; readAt: Date }) {
  const next = card.targets
    .filter((one) => one.due_at !== null && one.schedule_state !== "settled")
    .flatMap((one) => {
      const at = dateOf(one.due_at);
      return at === null ? [] : [{ at, zone: one.due_tz ?? readZone() }];
    })
    .sort((a, b) => a.at.getTime() - b.at.getTime())[0];
  if (!next) return null;
  return (
    <span className="text-sm text-text-muted">
      {next.at < readAt ? (
        <Trans id="posts.row.was_due">
          Was due <LocalizedDateTime value={next.at} timeZone={next.zone} />
        </Trans>
      ) : (
        <Trans id="posts.row.goes_out">
          Goes out <LocalizedDateTime value={next.at} timeZone={next.zone} />
        </Trans>
      )}
    </span>
  );
}

// Schedule and Submit for approval stay in the composer: the board only links there.
function ComposerLinks({ ws, card, name }: { ws: string; card: Card; name: string }) {
  const to = `/w/${ws}/posts/${card.id}/edit`;
  return (
    <>
      <Link to={to} data-testid="board-link-schedule" className={LINK}>
        <Trans id="posts.action.schedule">Schedule</Trans>
        <SrName>{name}</SrName>
      </Link>
      {card.approval_covers ? (
        <Link to={to} data-testid="board-link-submit" className={LINK}>
          <Trans id="board.card.submit">Submit for approval</Trans>
          <SrName>{name}</SrName>
        </Link>
      ) : null}
    </>
  );
}

interface Props {
  readonly ws: string;
  readonly card: Card;
  readonly readAt: Date;
  readonly canEdit: boolean;
  readonly place: Place;
}

export function BoardCard({ ws, card, readAt, canEdit, place }: Props) {
  const { t, i18n } = useLingui();
  const statusWord = useStatusWord()(card.status);
  const reason = reasonWords(card.move_reason);
  const refused = reason && i18n._(reason);
  const noText = t({ id: "posts.row.no_text", message: "No text yet" });
  const name = card.excerpt ?? noText;
  return (
    <GridListItem
      id={card.id}
      textValue={card.excerpt ?? noText}
      data-testid="board-card"
      data-post-id={card.id}
      className={`${CARD} ${CARD_OPENS} flex flex-col items-start gap-3 outline-offset-2 data-[focus-visible]:outline-2 data-[focus-visible]:outline-focus [&>a:first-child]:font-semibold`}
    >
      <Link to={`/w/${ws}/posts/${card.id}`} className="min-h-6 pointer-coarse:min-h-11 link-alone">
        {card.excerpt ? <DirText>{card.excerpt}</DirText> : noText}
      </Link>
      {/* Only a status that is also a headline has a word here. */}
      {statusWord ? <HeadlineTag status={card.status as HeadlineKey}>{statusWord}</HeadlineTag> : null}
      <Approval card={card} />
      <When card={card} readAt={readAt} />
      {card.labels.length > 0 ? (
        <TagRow
          tags={card.labels.map((label) => ({
            key: label.id,
            tag: <LabelChip name={label.name} colour={label.colour} />,
          }))}
        />
      ) : null}
      {refused ? <p className="text-sm text-text-muted">{refused}</p> : null}
      <div className="flex flex-wrap items-center gap-2">
        {canEdit && card.status === "draft" ? <ComposerLinks ws={ws} card={card} name={name} /> : null}
        {card.moves.length > 0 ? <MoveMenu ws={ws} card={card} name={name} place={place} /> : null}
        {card.approval?.can_withdraw ? (
          <WithdrawButton ws={ws} approval={card.approval} name={name} place={place} />
        ) : null}
      </div>
    </GridListItem>
  );
}
