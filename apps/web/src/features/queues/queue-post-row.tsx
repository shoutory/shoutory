import { Trans, useLingui } from "@lingui/react/macro";
import { GridListItem, Menu, MenuItem, MenuTrigger, Popover } from "react-aria-components";
import { Link } from "react-router";
import { formatDate } from "../../i18n/i18n";
import { Button } from "../../ui/button";
import { CARD, CARD_OPENS } from "../../ui/card";
import { DirText, isolate, SrName } from "../../ui/dir-text";
import { DragGrip } from "../../ui/drag-grip";
import { useFormatPrefs } from "../../ui/localized";
import type { QueuedPost } from "./arrange";
import { SLOT_WHEN } from "./queue-dialogs";

export type MoveChoice = "top" | "up" | "down" | "slot";

const ITEM =
  "flex min-h-11 items-center rounded-sm px-3 text-md text-text outline-none data-[focused]:bg-surface-2";

// Where the post stands among those that can move.
export interface Ends {
  first: boolean;
  last: boolean;
}

interface MenuProps {
  name: string;
  ends: Ends;
  busy: boolean;
  onChoose: (choice: MoveChoice) => void;
}

// Each choice with its words and, where it would do nothing, why.
function useItems({ first, last }: Ends): [MoveChoice, string, string | undefined][] {
  const { t } = useLingui();
  const atTop = first ? t({ id: "queues.move.is_first", message: "It is already first." }) : undefined;
  const atEnd = last ? t({ id: "queues.move.is_last", message: "It is already last." }) : undefined;
  return [
    ["top", t({ id: "queues.move.top", message: "Move to top" }), atTop],
    ["up", t({ id: "queues.move.up", message: "Move up" }), atTop],
    ["down", t({ id: "queues.move.down", message: "Move down" }), atEnd],
    ["slot", t({ id: "queues.move.slot", message: "Move to a slot…" }), undefined],
  ];
}

function MoveMenu({ name, ends, busy, onChoose }: MenuProps) {
  const { t } = useLingui();
  const items = useItems(ends);
  return (
    <MenuTrigger {...(busy ? { isOpen: false, onOpenChange: () => undefined } : {})}>
      <Button data-testid="queue-post-move" busy={busy} aria-disabled={busy}>
        <Trans id="queues.move.open">Move</Trans>
        <SrName>{name}</SrName>
      </Button>
      <Popover className="rounded-md border border-border bg-surface shadow-lg">
        <Menu
          aria-label={t({ id: "queues.move.menu", message: `Move ${isolate(name)}` })}
          onAction={(key) => onChoose(String(key) as MoveChoice)}
          disabledKeys={items.filter(([, , why]) => why !== undefined).map(([id]) => id)}
          className="flex flex-col p-2 outline-none"
        >
          {items.map(([id, label, why]) => (
            <MenuItem key={id} id={id} textValue={label} data-testid={`queue-move-${id}`} className={ITEM}>
              {label}
              {why === undefined ? null : <span className="ms-2 text-sm text-text-muted">{why}</span>}
            </MenuItem>
          ))}
        </Menu>
      </Popover>
    </MenuTrigger>
  );
}

function FixedWords({ fixed }: { fixed: "held" | "left" }) {
  return (
    <p className="text-sm text-text-muted">
      {fixed === "held" ? (
        <Trans id="queues.post.held">A client holds this post. Release it from its own page.</Trans>
      ) : (
        <Trans id="queues.post.left">This post has left the queue. Change it from its own page.</Trans>
      )}
    </p>
  );
}

export function QueuePostRow({
  ws,
  zone,
  post,
  ends,
  busy,
  onChoose,
}: {
  ws: string;
  zone: string;
  post: QueuedPost;
  ends: Ends;
  busy: boolean;
  onChoose: (choice: MoveChoice) => void;
}) {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  const name = post.excerpt || t({ id: "posts.row.no_text", message: "No text yet" });
  return (
    <GridListItem
      id={post.post_id}
      textValue={name}
      data-testid="queue-post"
      data-post-id={post.post_id}
      className={`${CARD} ${CARD_OPENS} flex flex-wrap items-center gap-3 outline-offset-2 data-[focus-visible]:outline-2 data-[focus-visible]:outline-focus [&>a]:font-semibold`}
    >
      {post.fixed === null ? (
        <DragGrip label={t({ id: "queues.move.drag", message: "Drag to move" })} testId="queue-post-drag" />
      ) : null}
      <time dateTime={post.slot_at} className="text-sm text-text-muted">
        {formatDate(new Date(post.slot_at), prefs, zone, SLOT_WHEN)}
      </time>
      <Link
        to={`/w/${ws}/posts/${post.post_id}`}
        className="min-h-6 pointer-coarse:min-h-11 min-w-0 grow basis-48 wrap-anywhere link-alone"
      >
        <DirText>{name}</DirText>
      </Link>
      {post.fixed === null ? (
        <MoveMenu {...{ name, ends, busy, onChoose }} />
      ) : (
        <FixedWords fixed={post.fixed} />
      )}
    </GridListItem>
  );
}
