import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { ApiError, request } from "../../http/client";
import { useSignIn } from "../../session/use-sign-in";
import { useOnline } from "../../shell/offline-banner";
import { useSubmissionKey } from "../../ui/change-actions";
import { asStored, type Doc, substitute, toDraft } from "./composer-data";
import { keptKey } from "./kept-words";

export type SaveState = "saved" | "saving" | "unsaved" | "paused";

const AUTOSAVE_MS = 2000;
const PAUSE_MS = 5000;

const answerSchema = z.object({
  id: z.string(),
  version_id: z.string(),
});
type Answer = z.infer<typeof answerSchema>;
type Submission = ReturnType<typeof useSubmissionKey>;

interface Baseline {
  json: string;
  version: string | null;
  postId: string | undefined;
}

export interface Buffered {
  at: string;
  doc: Doc;
}

// A blocked or full storage is a normal answer: the words are still in the page.
function readBuffer(key: string): Buffered | null {
  try {
    const text = localStorage.getItem(key);
    return text === null ? null : (JSON.parse(text) as Buffered);
  } catch (error) {
    if (error instanceof DOMException || error instanceof SyntaxError) return null;
    throw error;
  }
}

function writeBuffer(key: string, value: Buffered | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch (error) {
    if (!(error instanceof DOMException)) throw error;
  }
}

interface Args {
  userId: string;
  workspace: string;
  postId: string | undefined;
  version: string | null;
  doc: Doc;
  canSave: boolean;
  /** The server would refuse the document for now, so the save that follows typing waits. */
  notYet?: boolean;
  /** The values of the workspace's variables; with none, a variable is sent as typed. */
  values?: Readonly<Record<string, string>>;
  /** The channels that have the post: a save carries each as the server last took it. */
  sent?: ReadonlySet<string> | undefined;
  onCreated: (id: string) => void;
  onReplace: (doc: Doc) => void;
}

interface View {
  state: SaveState;
  savedAt: Date | null;
  failure: ApiError | null;
  /** The version someone else saved first; set while the person has not chosen yet. */
  conflict: string | null;
}

// The facts a save works from, kept in refs so a save that started earlier still reads the latest document.
function useCore(args: Args) {
  const baseline = useRef<Baseline>({
    json: JSON.stringify(args.doc),
    version: args.version,
    postId: args.postId,
  });
  const docRef = useRef(args.doc);
  docRef.current = args.doc;
  const held = useRef(false);
  const [view, setView] = useState<View>({
    state: "saved",
    savedAt: null,
    failure: null,
    conflict: null,
  });
  const patch = useCallback((change: Partial<View>) => setView((now) => ({ ...now, ...change })), []);
  const accepted = useCallback(
    () => setView((now) => (now.failure ? { ...now, failure: null, state: "saved" } : now)),
    [],
  );
  return { baseline, docRef, held, view, patch, accepted };
}
type Core = ReturnType<typeof useCore>;

function send(base: string, now: Baseline, doc: Doc, submission: Submission): Promise<Answer> {
  const body = { draft: toDraft(doc) };
  if (now.postId === undefined) {
    return request(answerSchema, `${base}/posts`, {
      method: "POST",
      body,
      idempotencyKey: submission.keyFor(body),
    });
  }
  return request(answerSchema, `${base}/posts/${now.postId}`, {
    method: "PATCH",
    body,
    headers: { "If-Match": `"${now.version}"` },
  });
}

interface Unanswered {
  readonly doc: Doc;
  readonly json: string;
  readonly version: Baseline["version"];
}

// A save whose answer was lost may have gone through, so it is sent again as it was before anything newer: the server
// answers it as the first one, and the writer meets no conflict with themself.
function useUnanswered() {
  const kept = useRef<Unanswered | null>(null);
  return useMemo(
    () => ({
      of: (now: Baseline) => (kept.current?.version === now.version ? kept.current : null),
      note: (error: ApiError, now: Baseline, doc: Doc, json: string) => {
        if (error.code !== "network") kept.current = null;
        else if (now.postId !== undefined) kept.current ??= { doc, json, version: now.version };
      },
      done: () => {
        kept.current = null;
      },
    }),
    [],
  );
}

// What each refusal of a save does to the screen: a conflict waits for a choice, a fast pace waits a moment, a lost
// network waits for the network, and anything else is shown.
function useRefusal({ held, patch }: Core, signIn: () => void, retry: () => void) {
  // The wait before trying again is dropped with the composer, so a page that was left never saves.
  const waiting = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(waiting.current), []);
  // The document the shown refusal is about.
  const refused = useRef("");
  return useCallback(
    (error: ApiError, json: string) => {
      patch({ state: "unsaved" });
      // A save the server never answered says nothing new about the document it refused.
      const unanswered = error.code === "network" || error.code === "too_many_requests";
      if (unanswered && json !== refused.current) patch({ failure: null });
      if (error.code === "precondition_failed") {
        held.current = true;
        patch({ conflict: error.details?.current_version_id ?? "" });
      } else if (error.state === "session_expired") signIn();
      else if (error.code === "too_many_requests") {
        patch({ state: "paused" });
        clearTimeout(waiting.current);
        waiting.current = setTimeout(retry, PAUSE_MS);
      } else if (error.code !== "network") {
        refused.current = json;
        patch({ failure: error });
      }
    },
    [held, patch, signIn, retry],
  );
}

// What a save that went through leaves behind: the version the next save is made against, and the state of the screen.
function useSettle({ userId, workspace }: Args, core: Core, onCreated: () => (id: string) => void) {
  const { baseline, docRef, patch } = core;
  return useCallback(
    (answer: Answer, json: string) => {
      const was = baseline.current.postId;
      baseline.current = { json, version: answer.version_id, postId: answer.id };
      writeBuffer(keptKey(userId, workspace, was), null);
      patch({
        savedAt: new Date(),
        state: JSON.stringify(docRef.current) === json ? "saved" : "unsaved",
        failure: null,
      });
      if (was === undefined) onCreated()(answer.id);
    },
    [userId, workspace, baseline, docRef, patch, onCreated],
  );
}

// Sends one document, after any earlier one whose answer was lost, and says whether the server took it.
function useDeliver(args: Args, core: Core, created: () => (id: string) => void, retry: () => void) {
  const { workspace } = args;
  const { baseline } = core;
  const signIn = useSignIn();
  const latestSignIn = useRef(signIn);
  latestSignIn.current = signIn;
  const signInNow = useCallback(() => latestSignIn.current(), []);
  const settle = useSettle(args, core, created);
  const submission = useSubmissionKey();
  const refuse = useRefusal(core, signInNow, retry);
  const unanswered = useUnanswered();

  return useCallback(
    async (sending: Doc, json: string): Promise<boolean> => {
      const base = `/api/v1/workspaces/${workspace}`;
      try {
        const lost = unanswered.of(baseline.current);
        // Compared as sent: with variables written in, the same words on the screen are another body.
        if (lost && JSON.stringify(lost.doc) !== JSON.stringify(sending)) {
          settle(await send(base, baseline.current, lost.doc, submission), lost.json);
          unanswered.done();
        }
        settle(await send(base, baseline.current, sending, submission), json);
        unanswered.done();
        submission.done();
        return true;
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        unanswered.note(error, baseline.current, sending, json);
        refuse(error, json);
        return false;
      }
    },
    [workspace, baseline, settle, refuse, submission, unanswered],
  );
}

function useSend(args: Args, core: Core) {
  const { baseline, docRef, held, patch } = core;
  const latest = useRef(args);
  latest.current = args;
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const again = useRef<() => void>(() => undefined);
  const created = useCallback(() => latest.current.onCreated, []);
  const retryNow = useCallback(() => again.current(), []);
  const deliver = useDeliver(args, core, created, retryNow);

  // `resolve` writes the values of the variables into the text that is sent, for a schedule or a publish; the document on
  // screen keeps its tokens, so what is saved as the person types is never changed by it.
  const run = useCallback(
    async (resolve = false): Promise<boolean> => {
      const json = JSON.stringify(docRef.current);
      const current = latest.current;
      const sending = resolve ? substitute(docRef.current, current.values ?? {}) : docRef.current;
      if (json === baseline.current.json && JSON.stringify(sending) === json) return true;
      if (held.current || !current.canSave || docRef.current.variants.length === 0 || !navigator.onLine) {
        patch({ state: "unsaved" });
        return false;
      }
      patch({ state: "saving" });
      return deliver(sending, json);
    },
    [baseline, docRef, held, patch, deliver],
  );

  return useCallback(
    (resolve = false): Promise<boolean> => {
      const next = chain.current.then(
        () => run(resolve),
        () => run(resolve),
      );
      chain.current = next;
      again.current = () => void next.then(() => run());
      return next;
    },
    [run],
  );
}

function useAutosave(
  args: Args,
  core: Core,
  saveNow: (resolve?: boolean) => Promise<boolean>,
  locked: boolean,
) {
  const online = useOnline();
  const { baseline, patch } = core;
  const json = JSON.stringify(args.doc);
  const { userId, workspace, canSave } = args;
  useEffect(() => {
    if (locked) return;
    const clean = json === baseline.current.json;
    const key = keptKey(userId, workspace, baseline.current.postId ?? args.postId);
    writeBuffer(key, clean ? null : { at: new Date().toISOString(), doc: core.docRef.current });
    // Back to what the server holds: a refusal of another document no longer stands.
    if (clean) core.accepted();
    if (!canSave || clean) return;
    patch({ state: "unsaved" });
    if (!online || args.notYet) return;
    const timer = setTimeout(() => void saveNow(), AUTOSAVE_MS);
    return () => clearTimeout(timer);
  }, [
    json,
    canSave,
    args.notYet,
    online,
    locked,
    userId,
    workspace,
    args.postId,
    saveNow,
    baseline,
    patch,
    core.docRef,
    core.accepted,
  ]);
  useEffect(() => {
    const hidden = () => document.visibilityState === "hidden" && void saveNow();
    document.addEventListener("visibilitychange", hidden);
    return () => document.removeEventListener("visibilitychange", hidden);
  }, [saveNow]);
  return online;
}

function useOffer(args: Args, baseline: RefObject<Baseline>) {
  const [offer, setOffer] = useState<Buffered | null>(() => {
    const kept = readBuffer(keptKey(args.userId, args.workspace, args.postId));
    return kept && JSON.stringify(kept.doc) !== baseline.current.json ? kept : null;
  });
  return {
    offer,
    restore: () => {
      if (offer) args.onReplace(offer.doc);
      setOffer(null);
    },
    discard: () => {
      writeBuffer(keptKey(args.userId, args.workspace, args.postId), null);
      setOffer(null);
    },
  };
}

/**
 * Saves the document to the server a little after the person stops typing, keeps a copy on this device until the server
 * has it, and holds the answers a screen needs: the state, a refusal, a conflict and the scheduled variants now changed.
 */
export function useSaver(args: Args) {
  const core = useCore(args);
  const { baseline, held, patch, view } = core;
  const doc = args.sent ? asStored(args.doc, JSON.parse(baseline.current.json) as Doc, args.sent) : args.doc;
  core.docRef.current = doc;
  const shaped = { ...args, doc };
  const saveNow = useSend(shaped, core);
  const { offer, restore, discard } = useOffer(args, baseline);
  const online = useAutosave(shaped, core, saveNow, offer !== null);
  return {
    ...view,
    offer,
    online,
    postId: baseline.current.postId,
    saveNow,
    restore,
    discard,
    keepMine: (theirs: string) => {
      baseline.current = { ...baseline.current, version: theirs };
      held.current = false;
      patch({ conflict: null });
      return saveNow();
    },
    // The server's own version of the document becomes the one the page holds: another person's save, or a restore.
    adopt: (doc: Doc, version: string) => {
      baseline.current = { ...baseline.current, json: JSON.stringify(doc), version };
      held.current = false;
      patch({ conflict: null, failure: null, state: "saved", savedAt: new Date() });
      args.onReplace(doc);
    },
    // A send was refused because someone saved first: the same choice a refused save asks for.
    conflicted: (theirs: string) => {
      held.current = true;
      patch({ conflict: theirs });
    },
    // The server moved on by another road: what it now holds is the base of the next save, and the screen stays.
    rebase: (doc: Doc, version: string) => {
      baseline.current = { ...baseline.current, json: JSON.stringify(doc), version };
      patch({});
    },
    // What was typed has gone to the server by the edit's road, so nothing of it waits to be saved.
    settled: () => patch({ state: "saved" }),
    /** The document the server last held, as the page saved it. */
    savedJson: () => baseline.current.json,
    /** The version the next save is made against. */
    currentVersion: () => baseline.current.version,
  };
}
