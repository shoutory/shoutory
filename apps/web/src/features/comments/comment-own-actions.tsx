import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useRef, useState } from "react";
import { useNeedsServer } from "../../shell/offline-banner";
import { Button } from "../../ui/button";
import { Dialog } from "../../ui/dialog";
import { keepPlace } from "../../ui/keep-place";
import { TextArea } from "../../ui/text-area";
import type { Comment } from "./comment-data";

type Server = ReturnType<typeof useNeedsServer>;

interface Props {
  readonly comment: Comment;
  readonly busy: boolean;
  /** Sends the new words; true once the server has them. */
  readonly save: (body: string) => Promise<boolean>;
  readonly remove: () => void;
}

interface EditorProps {
  readonly from: string;
  readonly held: Server;
  readonly save: Props["save"];
  readonly close: () => void;
}

function Editor({ from, held, save, close }: EditorProps) {
  const { t } = useLingui();
  const [body, setBody] = useState(from);
  const words = body.trim();
  const empty = t({ id: "comments.send.empty", message: "Write the comment first." });
  return (
    <div className="flex w-full flex-col gap-2">
      <TextArea
        label={t({ id: "comments.edit.label", message: "Your comment" })}
        testId="comment-edit-body"
        value={body}
        onChange={setBody}
        maxLength={2000}
        rows={3}
        autoFocus
      />
      <div className="flex flex-wrap gap-3">
        <Button
          data-testid="comment-edit-save"
          {...(words === "" ? { "aria-disabled": true as const, reason: empty } : held)}
          onPress={() => {
            if (words === "" || "aria-disabled" in held) return;
            // The typed words stay until the server has them, so a refusal loses nothing.
            void save(words).then((saved) => saved && close());
          }}
        >
          <Trans id="comments.edit.save">Save</Trans>
        </Button>
        <Button data-testid="comment-edit-cancel" onPress={close}>
          <Trans id="comments.edit.cancel">Cancel</Trans>
        </Button>
      </div>
    </div>
  );
}

interface ConfirmProps {
  readonly open: boolean;
  readonly setOpen: (open: boolean) => void;
  readonly remove: () => void;
}

// A deleted comment's words are gone, so it is asked about first.
function ConfirmDelete({ open, setOpen, remove }: ConfirmProps) {
  return (
    <Dialog
      isOpen={open}
      onOpenChange={setOpen}
      role="alertdialog"
      title={<Trans id="comments.delete.title">Delete this comment?</Trans>}
    >
      <p>
        <Trans id="comments.delete.impact">Its words are removed. This cannot be undone.</Trans>
      </p>
      <div className="flex flex-wrap justify-end gap-3">
        <Button data-testid="comment-delete-cancel" onPress={() => setOpen(false)}>
          <Trans id="comments.delete.cancel">Cancel</Trans>
        </Button>
        <Button
          rank="danger"
          data-testid="comment-delete-confirm"
          onPress={() => {
            setOpen(false);
            remove();
          }}
        >
          <Trans id="comments.delete.ok">Delete</Trans>
        </Button>
      </div>
    </Dialog>
  );
}

/** Edit and Delete of one comment, each offered only when the server says this person may. */
export function OwnActions({ comment, busy, save, remove }: Props) {
  const needsServer = useNeedsServer();
  const held: Server = busy ? { "aria-disabled": true, reason: "" } : needsServer;
  const [editing, setEditing] = useState(false);
  const [asking, setAsking] = useState(false);
  const press = (open: (value: boolean) => void) => () => {
    if (!("aria-disabled" in held)) open(true);
  };
  // The editor takes the buttons' place, so Edit gets the focus back when the editor closes.
  const edit = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(false);
  useEffect(() => {
    if (wasEditing.current && !editing) edit.current?.focus();
    wasEditing.current = editing;
  }, [editing]);
  if (!comment.can_edit && !comment.can_delete) return null;
  if (editing) {
    return <Editor from={comment.body} held={held} save={save} close={() => setEditing(false)} />;
  }
  return (
    <div ref={keepPlace} className="flex flex-wrap gap-3">
      {comment.can_edit ? (
        <Button ref={edit} data-testid="comment-edit" {...needsServer} onPress={press(setEditing)}>
          <Trans id="comments.edit">Edit</Trans>
        </Button>
      ) : null}
      {comment.can_delete ? (
        <Button rank="danger" data-testid="comment-delete" {...needsServer} onPress={press(setAsking)}>
          <Trans id="comments.delete">Delete</Trans>
        </Button>
      ) : null}
      <ConfirmDelete open={asking} setOpen={setAsking} remove={remove} />
    </div>
  );
}
