import { Trans, useLingui } from "@lingui/react/macro";
import { type ReactNode, type RefObject, useRef, useState } from "react";
import { Dialog, DialogTrigger, Heading, Popover } from "react-aria-components";
import { z } from "zod";
import { ApiError, request } from "../../http/client";
import { useNeedsServer } from "../../shell/offline-banner";
import { useSharesWithClients } from "../../shell/shell-data";
import { Button } from "../../ui/button";
import { Choice, Choices } from "../../ui/choices";
import { DirText } from "../../ui/dir-text";
import { ErrorPanel } from "../../ui/error-panel";
import { TextArea } from "../../ui/text-area";
import { type Anchor, type Picked, pickAnchor, type Visibility } from "./comment-data";

// The comment box. It opens on a button, never on a drag, so a keyboard user reaches it too. Nothing is shown
// as posted until the server has answered, and the visibility chip starts at "Team only" every time.
const made = z.looseObject({ id: z.string() });
const BODY_MAX = 2000;

interface Where {
  workspace: string;
  postId: string;
  versionId: string;
}

function Failure({ error }: { error: ApiError }) {
  if (error.details?.reason === "comment_cap") {
    return (
      <ErrorPanel
        focusOnMount
        error={error}
        what={<Trans id="comments.send.cap.what">This version has the most comments it can hold</Trans>}
        meaning={
          <Trans id="comments.send.cap.meaning">
            Resolve a thread or comment on a newer version. Nothing was sent.
          </Trans>
        }
      />
    );
  }
  const stale = error.state === "not_found";
  return (
    <ErrorPanel
      focusOnMount
      error={error}
      what={<Trans id="comments.send.failed.what">We could not send this comment</Trans>}
      meaning={
        stale ? (
          <Trans id="comments.send.failed.gone">
            This post or its text is no longer here. Reload the page.
          </Trans>
        ) : (
          <Trans id="comments.send.failed.meaning">Nothing was sent. Try again.</Trans>
        )
      }
    />
  );
}

function VisibilityChip({ value, onChange }: { value: Visibility; onChange: (next: Visibility) => void }) {
  return (
    <div className="flex flex-col gap-1">
      <Choices
        label={<Trans id="comments.visibility.label">Who can see this comment</Trans>}
        value={value}
        onChange={(next) => onChange(next === "client" ? "client" : "team")}
      >
        <Choice value="team" testId="comment-visibility-team">
          <Trans id="comments.visibility.team">Team only</Trans>
        </Choice>
        <Choice value="client" testId="comment-visibility-client">
          <Trans id="comments.visibility.client">Visible to client</Trans>
        </Choice>
      </Choices>
      <p data-testid="comment-visibility-note" role="status" className="text-sm text-text-muted">
        {value === "client" ? (
          <Trans id="comments.visibility.client_note">The client will see this comment.</Trans>
        ) : (
          <Trans id="comments.visibility.team_note">Only your team sees this comment.</Trans>
        )}
      </p>
    </div>
  );
}

// One send: busy while it runs, the refusal kept for the box, and the page told only when the server accepted it.
function useSend(where: Where, onSent: () => void) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ApiError | null>(null);
  const send = async (body: unknown) => {
    setBusy(true);
    setFailure(null);
    try {
      await request(made, `/api/v1/workspaces/${where.workspace}/posts/${where.postId}/comments`, {
        method: "POST",
        body,
      });
      onSent();
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setFailure(error);
    } finally {
      setBusy(false);
    }
  };
  return { busy, failure, send };
}

function SendButton({ busy, empty, run }: { busy: boolean; empty: boolean; run: () => void }) {
  const { t } = useLingui();
  const needsServer = useNeedsServer();
  let hold: Record<string, unknown> = needsServer;
  if (busy) hold = { "aria-disabled": true, reason: t({ id: "comments.send.busy", message: "Sending" }) };
  else if (empty) {
    hold = {
      "aria-disabled": true,
      reason: t({ id: "comments.send.empty", message: "Write the comment first." }),
    };
  }
  return (
    <Button
      data-testid="comment-send"
      busy={busy}
      {...hold}
      onPress={() => {
        if (!empty && !busy) run();
      }}
    >
      <Trans id="comments.send">Send</Trans>
    </Button>
  );
}

function Form({ where, anchor, onSent, onCancel }: FormProps) {
  const { t } = useLingui();
  const [body, setBody] = useState("");
  const [replacement, setReplacement] = useState("");
  const [chosen, setVisibility] = useState<Visibility>("team");
  const withClients = useSharesWithClients(where.workspace);
  const visibility = withClients ? chosen : "team";
  const { busy, failure, send } = useSend(where, onSent);
  const suggestion = anchor !== null && replacement !== "" ? { replacement } : null;
  return (
    <div className="flex flex-col gap-4">
      {anchor === null ? null : (
        <p data-testid="comment-quote" className="text-sm">
          <Trans id="comments.on_text">On:</Trans> <DirText>{anchor.quote}</DirText>
        </p>
      )}
      <TextArea
        label={t({ id: "comments.body.label", message: "Comment" })}
        testId="comment-body"
        value={body}
        onChange={setBody}
        maxLength={BODY_MAX}
        rows={3}
      />
      {anchor === null ? null : (
        <TextArea
          label={t({ id: "comments.replacement.label", message: "Suggested text (optional)" })}
          testId="comment-replacement"
          value={replacement}
          onChange={setReplacement}
          rows={2}
        />
      )}
      {withClients ? <VisibilityChip value={visibility} onChange={setVisibility} /> : null}
      {failure === null ? null : <Failure error={failure} />}
      <div className="flex gap-3">
        <SendButton
          busy={busy}
          empty={body.trim() === ""}
          run={() => void send({ version_id: where.versionId, anchor, visibility, body, suggestion })}
        />
        <Button data-testid="comment-cancel" onPress={onCancel}>
          <Trans id="comments.cancel">Cancel</Trans>
        </Button>
      </div>
    </div>
  );
}

interface FormProps {
  where: Where;
  anchor: Anchor | null;
  onSent: () => void;
  onCancel: () => void;
}

// The UTF-16 range the person selected inside `container`, or null when nothing in it is selected.
export function selectedUnits(container: HTMLElement): [number, number] | null {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  if (!container.contains(range.commonAncestorContainer)) return null;
  const before = document.createRange();
  before.selectNodeContents(container);
  before.setEnd(range.startContainer, range.startOffset);
  const start = before.toString().length;
  return [start, start + range.toString().length];
}

/** "Comment on selection" for one variant's text: the selection inside `text` becomes the anchor. */
export function SelectionComment({
  where,
  variant,
  text,
  textRef,
  onSent,
}: {
  where: Where;
  variant: Anchor["variant"];
  text: string;
  textRef: RefObject<HTMLElement | null>;
  onSent: () => void;
}) {
  const pick = (): Picked => {
    const units = textRef.current ? selectedUnits(textRef.current) : null;
    return units === null ? { kind: "empty" } : pickAnchor(text, units[0], units[1], variant);
  };
  return (
    <CommentButton
      testId="comment-on-selection"
      where={where}
      label={<Trans id="comments.on_selection">Comment on selection</Trans>}
      pick={pick}
      onSent={onSent}
    />
  );
}

/**
 * A button that opens the comment box. `pick` runs when the button is pressed: a selection that holds nothing keeps
 * the box closed and says so, and a whole-post comment has no anchor.
 */
export function CommentButton({
  where,
  label,
  pick,
  onSent,
  testId,
}: {
  where: Where;
  label: ReactNode;
  pick: () => Picked | null;
  onSent: () => void;
  testId: string;
}) {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState<ReactNode>(null);
  const anchor = useRef<Anchor | null>(null);
  const press = () => {
    const picked = pick();
    if (picked?.kind === "empty") {
      setNote(
        <Trans id="comments.pick.empty">
          Select the words to comment on first, or comment on the whole post.
        </Trans>,
      );
      return;
    }
    if (picked?.kind === "too_long") {
      setNote(
        <Trans id="comments.pick.too_long">That selection is too long. Select up to 500 characters.</Trans>,
      );
      return;
    }
    setNote(null);
    anchor.current = picked?.kind === "anchor" ? picked.anchor : null;
    setOpen(true);
  };
  return (
    <>
      <DialogTrigger isOpen={open} onOpenChange={(next) => (next ? press() : setOpen(false))}>
        <Button data-testid={testId}>{label}</Button>
        <Popover className="w-96 max-w-[calc(100vw-2rem)] rounded-md border border-border bg-surface p-5 shadow-lg">
          <Dialog data-testid="comment-popover" className="flex flex-col gap-4 outline-none">
            <Heading slot="title" className="font-heading text-lg">
              <Trans id="comments.new.title">New comment</Trans>
            </Heading>
            <Form
              where={where}
              anchor={anchor.current}
              onSent={() => {
                setOpen(false);
                onSent();
              }}
              onCancel={() => setOpen(false)}
            />
          </Dialog>
        </Popover>
      </DialogTrigger>
      {note === null ? null : (
        <p data-testid="comment-pick-note" role="status" className="text-sm">
          {note}
        </p>
      )}
    </>
  );
}
