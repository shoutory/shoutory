import { Trans, useLingui } from "@lingui/react/macro";
import { MAX_WORDS, type WordFault, wordListFault } from "@shoutory/core/ai/banned-words";
import { type Ref, useRef, useState } from "react";
import { Form } from "react-aria-components";
import { useLoad } from "../../../account/use-load";
import { shellCopy } from "../../../auth/auth-copy";
import { SubmitButton, useAction } from "../../../auth/auth-frame";
import { request } from "../../../http/client";
import type { Workspace } from "../../../shell/shell-data";
import { Button } from "../../../ui/button";
import { DirText, isolate } from "../../../ui/dir-text";
import { ErrorPanel } from "../../../ui/error-panel";
import { LeaveGuard } from "../../../ui/leave-guard";
import { LoadingStatus } from "../../../ui/loading-status";
import { TextField } from "../../../ui/text-field";
import { type Kit, kitPath, kitSchema } from "./kit-data";

const sameWords = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((word, at) => word === b[at]);

// The word being typed, and why it may not join the list.
function useEntry(words: readonly string[], join: (next: string[]) => void, edited: () => void) {
  const [entry, setEntry] = useState("");
  const [fault, setFault] = useState<WordFault | null>(null);
  const type = (next: string) => {
    setEntry(next);
    setFault(null);
    edited();
  };
  const clear = () => type("");
  // The list with the typed word in it, or nothing while that word may not join.
  const add = (): readonly string[] | null => {
    const word = entry.trim();
    if (word === "") return words;
    const next = [...words, word];
    const found = wordListFault(next);
    if (found) {
      setFault(found.fault);
      return null;
    }
    join(next);
    clear();
    return next;
  };
  return { entry, fault, type, clear, add };
}

// The list to send is named at the press, before the state that holds a typed word is rendered.
function useSave(workspace: string, version: number, onSaved: (kit: Kit, sent: readonly string[]) => void) {
  const sending = useRef<readonly string[]>([]);
  const save = useAction(async () => {
    const answer = await request(kitSchema, kitPath(workspace), {
      method: "PUT",
      body: { banned_words: sending.current },
      headers: { "If-Match": `"${version}"` },
    });
    onSaved(answer, sending.current);
  });
  const send = (words: readonly string[]) => {
    sending.current = words;
    void save.run();
  };
  return { ...save, send };
}

function useDraft(workspace: string, first: Kit) {
  const [saved, setSaved] = useState(first);
  const [words, setWords] = useState(first.banned_words);
  const [done, setDone] = useState(false);
  const [asking, setAsking] = useState(false);
  const changeWords = (next: string[]) => {
    setWords(next);
    setDone(false);
  };
  const typing = useEntry(words, changeWords, () => setDone(false));
  const reset = (kit: Kit) => {
    setSaved(kit);
    changeWords(kit.banned_words);
    typing.clear();
    setAsking(false);
  };
  const onScreen = useRef(words);
  onScreen.current = words;
  const save = useSave(workspace, saved.version, (answer, sent) => {
    setSaved(answer);
    // The list on the screen follows the answer only where nothing was changed since the press.
    const untouched = sameWords(onScreen.current, sent);
    if (untouched) setWords(answer.banned_words);
    setDone(untouched);
  });
  const latest = useAction(async () => {
    reset(await request(kitSchema, kitPath(workspace)));
    save.reset();
  });
  const dirty = !sameWords(words, saved.banned_words) || typing.entry.trim() !== "";
  const remove = (word: string) => changeWords(words.filter((one) => one !== word));
  const cancel = () => {
    reset(saved);
    save.reset();
  };
  const askLatest = () => (dirty ? setAsking(true) : void latest.run());
  // False when the typed word keeps the list from being sent.
  const submit = (): boolean => {
    const next = typing.add();
    if (next === null) return false;
    save.send(next);
    return true;
  };
  return {
    ...typing,
    words,
    remove,
    done,
    dirty,
    save,
    submit,
    latest,
    asking,
    setAsking,
    askLatest,
    cancel,
  };
}

type Draft = ReturnType<typeof useDraft>;

function useFaultWords(fault: WordFault | null): string | undefined {
  const { t } = useLingui();
  if (fault === "duplicate") return t({ id: "ai.words.duplicate", message: "This is already in the list." });
  if (fault === "too_long") return t({ id: "ai.words.too_long", message: "Use at most 60 characters." });
  if (fault === "full")
    return t({ id: "ai.words.full", message: "The list is full. Remove one to add another." });
  return undefined;
}

function AddWord({ draft, inputRef }: { draft: Draft; inputRef: Ref<HTMLInputElement> }) {
  const { t } = useLingui();
  const full = draft.words.length >= MAX_WORDS;
  const error = useFaultWords(full ? "full" : draft.fault);
  return (
    <Form
      onSubmit={(event) => {
        event.preventDefault();
        if (!full) draft.add();
      }}
      className="flex flex-col items-start gap-3"
    >
      <TextField
        label={t({ id: "ai.words.field", message: "Word or phrase" })}
        testId="ai-word"
        value={draft.entry}
        onChange={draft.type}
        inputRef={inputRef}
        {...(error === undefined ? {} : { errorMessage: error })}
      />
      <Button type="submit" data-testid="ai-word-add" aria-disabled={full}>
        <Trans id="ai.words.add">Add</Trans>
      </Button>
    </Form>
  );
}

function WordList({ words, remove }: { words: readonly string[]; remove?: (word: string) => void }) {
  const { t } = useLingui();
  if (words.length === 0)
    return (
      <p data-testid="ai-words-empty">
        <Trans id="ai.words.empty">No words yet.</Trans>
      </p>
    );
  return (
    <ul className="flex flex-col gap-2">
      {words.map((listed) => {
        const word = isolate(listed);
        return (
          <li key={listed} data-testid="ai-words-item" className="flex flex-wrap items-center gap-3">
            <DirText>{listed}</DirText>
            {remove ? (
              <Button onPress={() => remove(listed)}>
                {t({ id: "ai.words.remove", message: `Remove ${word}` })}
              </Button>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

// Each answer takes the buttons away, so the focus goes to the word field first.
function ReplaceAsk({ draft, focusField }: { draft: Draft; focusField: () => void }) {
  const answer = (act: () => unknown) => () => {
    focusField();
    void act();
  };
  return (
    <fieldset className="flex flex-col gap-2">
      <legend>
        <Trans id="ai.words.replace_ask">Replace your list with the latest saved list?</Trans>
      </legend>
      <div className="flex flex-wrap gap-3">
        <Button onPress={answer(() => draft.latest.run())}>
          <Trans id="ai.words.replace">Replace my list</Trans>
        </Button>
        <Button onPress={answer(() => draft.setAsking(false))}>
          <Trans id="ai.words.keep">Keep mine</Trans>
        </Button>
      </div>
    </fieldset>
  );
}

// A list changed by someone else keeps what was typed and offers the latest, as the team notes do.
function SaveFailure({ draft }: { draft: Draft }) {
  const failure = draft.save.failure;
  if (!failure) return null;
  if (failure.code !== "conflict")
    return <ErrorPanel focusOnMount error={failure} {...shellCopy("link", failure)} />;
  return (
    <>
      <ErrorPanel
        focusOnMount
        error={failure}
        what={<Trans id="ai.words.conflict.what">The list was changed by someone else</Trans>}
        meaning={
          <Trans id="ai.words.conflict.meaning">
            Your list is kept here. Load the latest list to see what changed, then save again.
          </Trans>
        }
      />
      <Button onPress={draft.askLatest}>
        <Trans id="ai.words.latest">Load the latest</Trans>
      </Button>
    </>
  );
}

function SaveForm({ draft, save, focusField }: { draft: Draft; save: () => void; focusField: () => void }) {
  return (
    <Form
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
      className="flex flex-col items-start gap-3"
    >
      {draft.latest.failure ? (
        <ErrorPanel
          focusOnMount
          error={draft.latest.failure}
          what={<Trans id="ai.words.latest_failed">We could not load the latest list</Trans>}
        />
      ) : null}
      <div className="flex flex-wrap items-center gap-3">
        <SubmitButton
          rank="quiet"
          pending={draft.save.pending}
          online={draft.save.online}
          testId="ai-words-save"
        >
          <Trans id="ai.words.save">Save the list</Trans>
        </SubmitButton>
        {draft.dirty ? (
          <Button
            onPress={() => {
              draft.cancel();
              focusField();
            }}
          >
            <Trans id="ai.words.cancel">Cancel</Trans>
          </Button>
        ) : null}
      </div>
      <p role="status">
        {draft.done && !draft.save.failure ? <Trans id="ai.words.saved">List saved</Trans> : null}
      </p>
      <SaveFailure draft={draft} />
      {draft.asking ? <ReplaceAsk draft={draft} focusField={focusField} /> : null}
    </Form>
  );
}

function EditableList({ workspace, first }: { workspace: string; first: Kit }) {
  const draft = useDraft(workspace, first);
  const field = useRef<HTMLInputElement>(null);
  // The button that was pressed goes with its word, so the focus goes to the field.
  const remove = (word: string) => {
    draft.remove(word);
    field.current?.focus();
  };
  return (
    <>
      <LeaveGuard
        dirty={draft.dirty}
        testId="ai-words-leave"
        body={<Trans id="ai.words.leave">Your changes to the list are not saved.</Trans>}
      />
      <AddWord draft={draft} inputRef={field} />
      <WordList words={draft.words} remove={remove} />
      <SaveForm
        draft={draft}
        focusField={() => field.current?.focus()}
        save={() => {
          if (!draft.submit()) field.current?.focus();
        }}
      />
    </>
  );
}

function Words({ workspace, kit }: { workspace: Workspace; kit: Kit }) {
  const canEdit = workspace.permissions.includes("settings.manage") && !workspace.archived_at;
  if (canEdit) return <EditableList workspace={workspace.id} first={kit} />;
  return (
    <>
      <WordList words={kit.banned_words} />
      <p>
        <Trans id="ai.words.denied">Only people who manage settings can change this list.</Trans>
      </p>
    </>
  );
}

/** "Words to avoid" of the workspace's agent settings, for everyone who reads the workspace. */
export function WordsSection({ workspace }: { workspace: Workspace }) {
  const { state, reload } = useLoad(kitSchema, kitPath(workspace.id));
  if (state.status === "loading")
    return <LoadingStatus shape="form" label={<Trans id="system.loading">Loading</Trans>} retry={reload} />;
  return (
    <section className="flex max-w-md flex-col gap-3" data-testid="ai-words">
      <h2 className="font-heading text-xl">
        <Trans id="ai.words.title">Words to avoid</Trans>
      </h2>
      <p className="text-text-muted">
        <Trans id="ai.words.help">
          AI suggestions that hold one of these are marked. Your own posts are not checked.
        </Trans>
      </p>
      {state.status === "failed" ? (
        <ErrorPanel focusOnMount error={state.error} onRetry={reload} {...shellCopy("link", state.error)} />
      ) : (
        <Words workspace={workspace} kit={state.data} />
      )}
    </section>
  );
}
