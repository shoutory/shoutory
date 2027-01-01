import { useLingui } from "@lingui/react/macro";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, request, requestPages } from "../../http/client";
import {
  type Fit,
  fitSchema,
  hasThumb,
  type Media,
  mediaSchema,
  STATE_WORDS,
  stateOf,
  UNKNOWN_STATE,
} from "../media/media";
import { type Session, uploadFile } from "./upload";

export type Facts = ReadonlyMap<string, Media>;

/** The word for a file's state; a state this page does not know gets the unknown word, never Ready. */
export function useStateWord() {
  const { i18n } = useLingui();
  return (state: string): string => {
    const known = stateOf(state);
    return i18n._(known === "unknown" ? UNKNOWN_STATE : STATE_WORDS[known]);
  };
}

// A file still being prepared is asked about again, for about two minutes.
const RECHECK_MS = 3000;
const MOST_RECHECKS = 40;
const SETTLED = ["ready", "rejected"];
export const isSettled = (state: string) => SETTLED.includes(state);

// A read that may go through next time; any other answer is final.
const mayPass = ({ code, status }: ApiError) => code === "network" || status === 429 || status >= 500;

// Reads a file until it is settled; a read that failed and may pass counts as one of the tries.
function useReader(workspace: string, keep: (row: Media) => void) {
  const [stopped, setStopped] = useState<ReadonlySet<string>>(new Set());
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  const read = useCallback(
    (id: string, again: number) => {
      const later = () => {
        if (again >= MOST_RECHECKS) return setStopped((now) => new Set(now).add(id));
        timers.current.add(setTimeout(() => read(id, again + 1), RECHECK_MS));
      };
      request(mediaSchema, `/api/v1/workspaces/${workspace}/media/${id}`).then(
        (row) => {
          keep(row);
          if (!SETTLED.includes(row.state)) later();
        },
        (error: unknown) => {
          if (!(error instanceof ApiError)) throw error;
          if (mayPass(error)) later();
          else if (error.code === "not_found") setGone((now) => new Set(now).add(id));
        },
      );
    },
    [workspace, keep],
  );
  const check = (id: string) => {
    setStopped((now) => new Set([...now].filter((one) => one !== id)));
    read(id, 0);
  };
  useEffect(() => () => timers.current.forEach(clearTimeout), []);
  return { read, stopped, gone, check };
}

/**
 * The name, type and state of each file the draft uses, kept, and read again while the file is being prepared or after
 * a failed read. `stopped` names the files no longer read, which `check` reads on; `gone` those the server has not.
 */
export function useMediaFacts(workspace: string, ids: readonly string[]) {
  const [facts, setFacts] = useState<Map<string, Media>>(new Map());
  const asked = useRef(new Set<string>());
  const wanted = ids.join(",");
  const keep = useCallback((row: Media) => setFacts((now) => new Map(now).set(row.id, row)), []);
  const { read, stopped, gone, check } = useReader(workspace, keep);
  const remember = useCallback(
    (row: Media) => {
      asked.current.add(row.id);
      keep(row);
      if (!SETTLED.includes(row.state)) read(row.id, 0);
    },
    [read, keep],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: `wanted` stands for `ids`
  useEffect(() => {
    for (const id of ids.filter((one) => !asked.current.has(one))) {
      asked.current.add(id);
      read(id, 0);
    }
  }, [read, wanted]);
  return { facts, remember, stopped, gone, check };
}

/** The address of a file's thumbnail, once it has one: asking sooner would show a broken picture. */
export function thumbOf(facts: Facts, workspace: string, id: string | undefined): string | undefined {
  const row = id === undefined ? undefined : facts.get(id);
  return row && hasThumb(row)
    ? `/api/v1/workspaces/${workspace}/media/${row.id}/derivatives/thumb`
    : undefined;
}

const fitRows = fitSchema.shape.data;

/** Where each file fits: one answer per file, by channel. */
export function useFits(workspace: string, ids: readonly string[]) {
  const [fits, setFits] = useState<Map<string, Map<string, Fit>>>(new Map());
  const asked = useRef(new Set<string>());
  const wanted = ids.join(",");
  // biome-ignore lint/correctness/useExhaustiveDependencies: `wanted` stands for `ids`
  useEffect(() => {
    for (const id of ids.filter((one) => !asked.current.has(one))) {
      asked.current.add(id);
      requestPages(fitRows, `/api/v1/workspaces/${workspace}/media/${id}/fit`).then(
        (rows) => setFits((now) => new Map(now).set(id, new Map(rows.map((row) => [row.channel_id, row])))),
        (error: unknown) => {
          if (!(error instanceof ApiError)) throw error;
        },
      );
    }
  }, [workspace, wanted]);
  return fits;
}

export interface Entry {
  key: number;
  name: string;
  percent: number;
  status: "uploading" | "done" | "failed";
  duplicate: boolean;
  error: ApiError | null;
  /** The file it became, once sent. */
  mediaId?: string;
}

type Uploaded = (id: string, mime: string, duplicate: boolean, name: string, key: number) => void;

interface Held {
  file: File;
  session?: Session;
  /** Where this file goes, when the screen has more than one place for one. */
  into?: Uploaded;
}

const startingEntry = (key: number, name: string): Entry => ({
  key,
  name,
  percent: 0,
  status: "uploading",
  duplicate: false,
  error: null,
});

/** Uploads files one at a time, each with its progress; a failed one is tried again from where it stopped. */
export function useUploader(workspace: string, onUploaded: Uploaded) {
  // The newest handler, so a file that ends later adds itself to the newest document.
  const onDone = useRef(onUploaded);
  onDone.current = onUploaded;
  const [entries, setEntries] = useState<Entry[]>([]);
  const held = useRef(new Map<number, Held>());
  const next = useRef(0);
  // The file last picked or tried again; a screen that holds one file takes only that one.
  const last = useRef(-1);
  const change = useCallback(
    (key: number, patch: Partial<Entry>) =>
      setEntries((now) => now.map((entry) => (entry.key === key ? { ...entry, ...patch } : entry))),
    [],
  );

  const run = useCallback(
    async (key: number) => {
      const one = held.current.get(key);
      if (!one) return;
      change(key, { status: "uploading", error: null });
      try {
        const done = await uploadFile(workspace, one.file, {
          ...(one.session ? { resume: one.session } : {}),
          onSession: (session) => {
            one.session = session;
          },
          onProgress: (percent) => change(key, { percent }),
        });
        change(key, { status: "done", duplicate: done.duplicate, percent: 100, mediaId: done.id });
        (one.into ?? onDone.current)(done.id, one.file.type, done.duplicate, one.file.name, key);
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        change(key, { status: "failed", error });
      }
    },
    [workspace, change],
  );

  const add = useCallback(
    async (files: readonly File[], into?: Uploaded) => {
      const fresh = files.map((file) => ({ key: next.current++, file }));
      for (const { key, file } of fresh) held.current.set(key, { file, ...(into ? { into } : {}) });
      last.current = next.current - 1;
      setEntries((now) => [...now, ...fresh.map(({ key, file }) => startingEntry(key, file.name))]);
      for (const { key } of fresh) await run(key);
    },
    [run],
  );
  const retry = (key: number) => {
    last.current = key;
    void run(key);
  };
  // A file taken off what it was sent for is no longer listed as sent.
  const forget = (mediaId: string) => setEntries((now) => now.filter((entry) => entry.mediaId !== mediaId));
  return { entries, add, retry, forget, last };
}
