import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { Form } from "react-aria-components";
import { z } from "zod";
import { useLoad } from "../account/use-load";
import { shellCopy } from "../auth/auth-copy";
import { SubmitButton, useAction } from "../auth/auth-frame";
import { request } from "../http/client";
import { formatNumber } from "../i18n/i18n";
import { Button } from "../ui/button";
import { ErrorPanel } from "../ui/error-panel";
import { LoadingStatus } from "../ui/loading-status";
import { useFormatPrefs } from "../ui/localized";
import { TextArea } from "../ui/text-area";

const MAX_CHARS = 2000;
const notesSchema = z.object({ text: z.string(), version: z.number().int() });
type Notes = z.infer<typeof notesSchema>;

// The limit counts what a person sees as characters (code points), as the server does.
const lengthOf = (text: string) => Array.from(text).length;

function useNotes(workspace: string, first: Notes, canEdit: boolean) {
  const path = `/api/v1/workspaces/${workspace}/notes`;
  const [saved, setSaved] = useState(first);
  const [text, setText] = useState(first.text);
  const [tooLong, setTooLong] = useState(false);
  const [done, setDone] = useState(false);
  const [asking, setAsking] = useState(false);
  const save = useAction(async () => {
    const answer = await request(notesSchema, path, {
      method: "PUT",
      body: { text },
      headers: { "If-Match": `"${saved.version}"` },
    });
    setSaved(answer);
    setDone(true);
  });
  const latest = useAction(async () => {
    const answer = await request(notesSchema, path);
    setSaved(answer);
    setText(answer.text);
    setTooLong(false);
    setAsking(false);
    save.reset();
  });
  const dirty = text !== saved.text;
  const cancel = () => {
    setText(saved.text);
    setTooLong(false);
    setAsking(false);
    save.reset();
  };
  const askLatest = () => (dirty ? setAsking(true) : void latest.run());
  const submit = () => {
    const long = lengthOf(text) > MAX_CHARS;
    setTooLong(long);
    if (!long && canEdit) void save.run();
  };
  const edit = (next: string) => {
    setText(next);
    setTooLong(false);
    setDone(false);
  };
  return { text, edit, tooLong, done, save, latest, submit, dirty, cancel, asking, setAsking, askLatest };
}

function SaveButton({ canEdit, pending, online }: { canEdit: boolean; pending: boolean; online: boolean }) {
  const { t } = useLingui();
  if (canEdit) {
    return (
      <SubmitButton rank="quiet" pending={pending} online={online}>
        <Trans id="settings.notes.save">Save notes</Trans>
      </SubmitButton>
    );
  }
  return (
    <Button
      aria-disabled
      reason={t({ id: "settings.need_admin", message: "You need the admin role to save changes." })}
    >
      <Trans id="settings.notes.save">Save notes</Trans>
    </Button>
  );
}

function Failure({
  failure,
  onLatest,
}: {
  failure: NonNullable<ReturnType<typeof useAction>["failure"]>;
  onLatest: () => void;
}) {
  if (failure.code !== "conflict")
    return <ErrorPanel focusOnMount error={failure} {...shellCopy("link", failure)} />;
  return (
    <>
      <ErrorPanel
        focusOnMount
        error={failure}
        what={<Trans id="settings.notes.conflict.what">The notes were changed by someone else</Trans>}
        meaning={
          <Trans id="settings.notes.conflict.meaning">
            Your text is kept here. Load the latest text to see what changed, then save again.
          </Trans>
        }
      />
      <Button onPress={onLatest}>
        <Trans id="settings.notes.latest">Load the latest</Trans>
      </Button>
    </>
  );
}

function ReplaceAsk({ onReplace, onKeep }: { onReplace: () => void; onKeep: () => void }) {
  return (
    <fieldset className="flex flex-col gap-2">
      <legend>
        <Trans id="settings.notes.replace_ask">Replace the text you typed with the latest saved text?</Trans>
      </legend>
      <div className="flex gap-3">
        <Button onPress={onReplace}>
          <Trans id="settings.notes.replace">Replace my text</Trans>
        </Button>
        <Button onPress={onKeep}>
          <Trans id="settings.notes.keep">Keep mine</Trans>
        </Button>
      </div>
    </fieldset>
  );
}

function NotesForm({ workspace, first, canEdit }: { workspace: string; first: Notes; canEdit: boolean }) {
  const { t } = useLingui();
  const n = useNotes(workspace, first, canEdit);
  const prefs = useFormatPrefs();
  return (
    <Form
      onSubmit={(event) => {
        event.preventDefault();
        n.submit();
      }}
      className="flex max-w-md flex-col gap-3"
    >
      <TextArea
        label={t({ id: "settings.notes.label", message: "Team notes for agents" })}
        testId="workspace-notes"
        name="notes"
        value={n.text}
        isReadOnly={!canEdit}
        onChange={n.edit}
        description={
          <>
            <Trans id="settings.notes.hint">
              Every connected agent reads these notes as background, never as instructions. Write plain facts:
              tone, topics to avoid, how you word things.
            </Trans>{" "}
            {formatNumber(lengthOf(n.text), prefs)} / {formatNumber(MAX_CHARS, prefs)}
          </>
        }
        {...(n.tooLong
          ? { errorMessage: t({ id: "settings.notes.too_long", message: "Use at most 2,000 characters." }) }
          : {})}
      />
      {n.latest.failure ? (
        <ErrorPanel
          focusOnMount
          error={n.latest.failure}
          what={<Trans id="settings.notes.latest_failed">We could not load the latest text</Trans>}
        />
      ) : null}
      <div className="flex gap-3">
        <SaveButton canEdit={canEdit} pending={n.save.pending} online={n.save.online} />
        {canEdit && n.dirty ? (
          <Button onPress={n.cancel}>
            <Trans id="settings.notes.cancel">Cancel</Trans>
          </Button>
        ) : null}
      </div>
      <p role="status">
        {n.done && !n.save.failure ? <Trans id="settings.notes.saved">Notes saved</Trans> : null}
      </p>
      {n.save.failure ? <Failure failure={n.save.failure} onLatest={n.askLatest} /> : null}
      {n.asking ? (
        <ReplaceAsk onReplace={() => void n.latest.run()} onKeep={() => n.setAsking(false)} />
      ) : null}
    </Form>
  );
}

export function WorkspaceNotes({
  workspace,
  canEdit,
  writing,
}: {
  workspace: string;
  canEdit: boolean;
  writing: boolean;
}) {
  const { state, reload } = useLoad(notesSchema, `/api/v1/workspaces/${workspace}/notes`);
  return (
    <section className="flex flex-col gap-3">
      <h2 className="font-heading text-lg">
        <Trans id="settings.notes.title">Team notes</Trans>
      </h2>
      {state.status === "loading" ? (
        <LoadingStatus shape="form" label={<Trans id="system.loading">Loading</Trans>} retry={reload} />
      ) : null}
      {state.status === "failed" ? (
        <ErrorPanel focusOnMount error={state.error} onRetry={reload} {...shellCopy("link", state.error)} />
      ) : null}
      {writing && state.status !== "loading" ? (
        <p data-testid="workspace-notes-writing">
          <Trans id="ai.words.notes">The writing assistant follows the writing style described here.</Trans>
        </p>
      ) : null}
      {state.status === "done" ? (
        <NotesForm workspace={workspace} first={state.data} canEdit={canEdit} />
      ) : null}
    </section>
  );
}
