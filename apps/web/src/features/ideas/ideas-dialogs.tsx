import { Trans, useLingui } from "@lingui/react/macro";
import { type FormEvent, type ReactNode, useEffect, useState } from "react";
import { Checkbox, CheckboxGroup } from "react-aria-components";
import { ApiError, keyedPost, outcomeUnknown, request, uuidv7 } from "../../http/client";
import { Box } from "../../ui/box";
import { Button } from "../../ui/button";
import { Dialog } from "../../ui/dialog";
import { DirText } from "../../ui/dir-text";
import { ErrorPanel } from "../../ui/error-panel";
import { LoadingStatus } from "../../ui/loading-status";
import { TextArea } from "../../ui/text-area";
import { TextField } from "../../ui/text-field";
import { UNCONFIRMED } from "../../ui/unconfirmed";
import { type Channel, RECONNECTABLE } from "../channels/channel-facts";
import { madeDraft } from "../composer/helpers/helpers-data";
import { BODY_MAX, type Idea, ideaFull, savedIdea, TITLE_MAX } from "./ideas-data";

function useTitles(): Record<string, string> {
  const { t } = useLingui();
  return {
    version_changed: t({ id: "ideas.refused.changed", message: "Someone changed this idea first" }),
    idea_cap: t({ id: "ideas.refused.cap", message: "This workspace has 1000 ideas" }),
    no_channel_left: t({
      id: "ideas.refused.no_channel",
      message: "None of the channels you picked can be reached",
    }),
  };
}

function Refusal({ error }: { error: ApiError }) {
  const { t } = useLingui();
  const titles = useTitles();
  const what =
    error.code === "not_found"
      ? t({ id: "ideas.refused.gone", message: "This idea no longer exists" })
      : (titles[error.details?.reason ?? ""] ??
        t({ id: "ideas.refused.failed", message: "We could not make this change" }));
  return <ErrorPanel focusOnMount error={error} what={what} />;
}

function ChangeRefusal({ error }: { error: ApiError }) {
  if (!outcomeUnknown(error)) return <Refusal error={error} />;
  return <ErrorPanel focusOnMount error={error} {...UNCONFIRMED} />;
}

// A lost answer may hide a change that was made, so the list is read again.
const lostReads = (onLost: () => void) => (error: unknown) => {
  if (error instanceof ApiError && outcomeUnknown(error)) onLost();
  throw error;
};

function SaveRefusal({ error }: { error: ApiError }) {
  if (!outcomeUnknown(error)) return <Refusal error={error} />;
  return (
    <ErrorPanel
      focusOnMount
      error={error}
      what={<Trans id="ideas.save.lost.what">The idea may have been saved</Trans>}
      meaning={<Trans id="ideas.save.lost.meaning">Check the list before you save it again.</Trans>}
    />
  );
}

// One write at a time: busy while it runs, and its refusal kept for the dialog to show.
function useWrite<T>(run: () => Promise<T>, done: (saved: T) => void) {
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<ApiError | null>(null);
  const go = async () => {
    if (busy) return;
    setBusy(true);
    setRefused(null);
    try {
      done(await run());
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setRefused(error);
    } finally {
      setBusy(false);
    }
  };
  return { busy, refused, go };
}

function Footer({
  busy,
  blocked = false,
  label,
  testId,
  onClose,
}: {
  busy: boolean;
  blocked?: boolean;
  label: ReactNode;
  testId: string;
  onClose: () => void;
}) {
  return (
    <div className="flex flex-wrap gap-3">
      <Button type="submit" data-testid={testId} busy={busy} aria-disabled={busy || blocked}>
        {label}
      </Button>
      <Button data-testid="ideas-cancel" onPress={onClose} aria-disabled={busy}>
        <Trans id="ideas.cancel">Cancel</Trans>
      </Button>
    </div>
  );
}

const base = (workspace: string) => `/api/v1/workspaces/${workspace}/ideas`;

// The notes of the idea being changed, read in full because the list holds only a preview; a new idea has none to read.
function useFullBody(workspace: string, idea: Idea | null) {
  const [body, setBody] = useState("");
  const [loaded, setLoaded] = useState(idea === null);
  const [loadFailure, setLoadFailure] = useState<ApiError | null>(null);
  useEffect(() => {
    if (idea === null) return;
    request(ideaFull, `${base(workspace)}/${idea.id}`).then(
      (full) => {
        setBody(full.body);
        setLoaded(true);
      },
      (error: unknown) => {
        if (!(error instanceof ApiError)) throw error;
        setLoadFailure(error);
      },
    );
  }, [workspace, idea]);
  return { body, setBody, loaded, loadFailure };
}

// A new idea, or a change to one.
export function IdeaDialog({
  workspace,
  idea,
  onClose,
  onSaved,
  onLost,
}: {
  workspace: string;
  idea: Idea | null;
  onClose: () => void;
  onSaved: () => void;
  onLost: () => void;
}) {
  const { t } = useLingui();
  const [title, setTitle] = useState(idea?.title ?? "");
  const { body, setBody, loaded, loadFailure } = useFullBody(workspace, idea);
  const write = useWrite(
    () =>
      request(savedIdea, idea === null ? base(workspace) : `${base(workspace)}/${idea.id}`, {
        method: idea === null ? "POST" : "PUT",
        body: idea === null ? { title, body } : { title, body, version: idea.version },
        idempotencyKey: uuidv7(),
      }).catch(lostReads(onLost)),
    onSaved,
  );
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void write.go();
  };
  return (
    <Dialog
      isOpen
      locked={write.busy}
      onOpenChange={(open) => !open && onClose()}
      title={
        idea === null ? (
          <Trans id="ideas.new.title">New idea</Trans>
        ) : (
          <Trans id="ideas.edit.title">Change this idea</Trans>
        )
      }
    >
      <form onSubmit={submit} className="flex flex-col gap-3" data-testid="ideas-form">
        {loadFailure ? <Refusal error={loadFailure} /> : null}
        <TextField
          label={t({ id: "ideas.field.title", message: "Title" })}
          testId="ideas-title"
          value={title}
          maxLength={TITLE_MAX}
          onChange={setTitle}
        />
        <TextArea
          label={t({ id: "ideas.field.body", message: "Notes" })}
          testId="ideas-body"
          value={body}
          isReadOnly={!loaded}
          maxLength={BODY_MAX}
          onChange={setBody}
          rows={6}
        />
        {write.refused === null ? null : <SaveRefusal error={write.refused} />}
        <Footer
          busy={write.busy}
          blocked={!loaded || title.trim() === ""}
          label={<Trans id="ideas.save">Save</Trans>}
          testId="ideas-save"
          onClose={onClose}
        />
      </form>
    </Dialog>
  );
}

// The channels a draft can be made for: the connected ones. Each conversion makes one draft with a variant for every channel
// picked, and the idea stays, so it can be converted again.
export function ConvertDialog({
  workspace,
  idea,
  channels,
  failure,
  onRetry,
  onClose,
  onMade,
  onLost,
}: {
  workspace: string;
  idea: Idea;
  onLost: () => void;
  /** The workspace's channels; none while they are still being read. */
  channels: readonly Channel[] | null;
  /** Set when the channels could not be read. */
  failure: ApiError | null;
  onRetry: () => void;
  onClose: () => void;
  onMade: (made: { id: string; dropped: string[] }) => void;
}) {
  const [post] = useState(keyedPost);
  const usable = (channels ?? []).filter((channel) => !RECONNECTABLE.has(channel.connection_state));
  const [picked, setPicked] = useState<string[]>([]);
  const write = useWrite(
    () =>
      post(madeDraft, `${base(workspace)}/${idea.id}/convert`, { channel_ids: picked }).catch(
        lostReads(onLost),
      ),
    onMade,
  );
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void write.go();
  };
  return (
    <Dialog
      isOpen
      locked={write.busy}
      onOpenChange={(open) => !open && onClose()}
      title={<Trans id="ideas.convert.title">Make a draft</Trans>}
    >
      <form onSubmit={submit} className="flex flex-col gap-3" data-testid="ideas-convert">
        <p>
          <Trans id="ideas.convert.explain">
            A draft is made from <DirText>{idea.title}</DirText> for each channel you pick. The idea stays,
            and you can make another draft from it later.
          </Trans>
        </p>
        {failure ? (
          <ErrorPanel
            error={failure}
            what={<Trans id="ideas.convert.load.what">We could not load the channels</Trans>}
            onRetry={onRetry}
          />
        ) : channels === null ? (
          <LoadingStatus
            shape="form"
            label={<Trans id="ideas.convert.loading">Loading channels</Trans>}
            retry={onRetry}
          />
        ) : (
          <ChannelChoice channels={usable} picked={picked} onChange={setPicked} />
        )}
        {write.refused === null ? null : <ChangeRefusal error={write.refused} />}
        <Footer
          busy={write.busy}
          blocked={picked.length === 0}
          label={<Trans id="ideas.convert.confirm">Make the draft</Trans>}
          testId="ideas-convert-confirm"
          onClose={onClose}
        />
      </form>
    </Dialog>
  );
}

function ChannelChoice({
  channels,
  picked,
  onChange,
}: {
  channels: readonly Channel[];
  picked: string[];
  onChange: (ids: string[]) => void;
}) {
  const { t } = useLingui();
  if (channels.length === 0) {
    return (
      <p data-testid="ideas-no-channels">
        <Trans id="ideas.convert.no_channels">Connect a channel first. A draft needs at least one.</Trans>
      </p>
    );
  }
  return (
    <CheckboxGroup
      value={picked}
      onChange={onChange}
      aria-label={t({ id: "ideas.convert.channels", message: "Channels to make the draft for" })}
      className="flex flex-col gap-2"
    >
      {channels.map((channel) => (
        <Checkbox
          key={channel.id}
          value={channel.id}
          data-testid="ideas-channel"
          className="group flex min-h-6 pointer-coarse:min-h-11 items-center gap-3 outline-none"
        >
          <Box />
          <DirText>{channel.nickname ?? channel.display_name}</DirText>
        </Checkbox>
      ))}
    </CheckboxGroup>
  );
}

export function DeleteDialog({
  workspace,
  idea,
  onClose,
  onDone,
  onLost,
}: {
  workspace: string;
  idea: Idea;
  onClose: () => void;
  onDone: () => void;
  onLost: () => void;
}) {
  const write = useWrite(
    () => request(savedIdea, `${base(workspace)}/${idea.id}`, { method: "DELETE" }).catch(lostReads(onLost)),
    onDone,
  );
  return (
    <Dialog
      isOpen
      role="alertdialog"
      locked={write.busy}
      onOpenChange={(open) => !open && onClose()}
      title={<Trans id="ideas.delete.title">Delete this idea?</Trans>}
    >
      <div className="flex flex-col gap-3" data-testid="ideas-delete-dialog">
        <p data-testid="ideas-delete-impact">
          <Trans id="ideas.delete.impact">
            <DirText>{idea.title}</DirText> is forgotten. Drafts already made from it stay as they are. This
            cannot be undone.
          </Trans>
        </p>
        {write.refused === null ? null : <ChangeRefusal error={write.refused} />}
        <div className="flex flex-wrap gap-3">
          <Button
            rank="danger"
            data-testid="ideas-delete-confirm"
            busy={write.busy}
            aria-disabled={write.busy}
            onPress={() => void write.go()}
          >
            <Trans id="ideas.delete.confirm">Delete idea</Trans>
          </Button>
          <Button data-testid="ideas-cancel" onPress={onClose} aria-disabled={write.busy}>
            <Trans id="ideas.cancel">Cancel</Trans>
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
