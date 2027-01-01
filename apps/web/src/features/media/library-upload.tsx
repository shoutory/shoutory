import { Trans } from "@lingui/react/macro";
import { useCallback, useEffect, useRef, useState } from "react";
import { FileTrigger } from "react-aria-components";
import { formatNumber } from "../../i18n/i18n";
import { useSignIn } from "../../session/use-sign-in";
import { Button } from "../../ui/button";
import { DirText } from "../../ui/dir-text";
import { useFormatPrefs } from "../../ui/localized";
import { isSettled, useMediaFacts, useUploader } from "../composer/media-state";
import { keepFile } from "./keep-file";
import { asApiError, type Media } from "./media";

// Gives each uploaded file's row to the list once it is read.
function useArrivals(ws: string, arrive: (row: Media) => void) {
  const [added, setAdded] = useState<readonly string[]>([]);
  const { facts } = useMediaFacts(ws, added);
  const due = useRef(new Set<string>());
  const shown = useRef(arrive);
  shown.current = arrive;
  useEffect(() => {
    for (const id of added) {
      const row = facts.get(id);
      if (row && due.current.delete(id)) shown.current(row);
    }
  }, [added, facts]);
  const expect = (id: string) => {
    due.current.add(id);
    setAdded((now) => [...now, id]);
  };
  return { facts, expect };
}

/**
 * Sends files from the library screen and marks each one as kept. A new file is shown first until the list is next
 * read, so the loaded pages, the selection and the focus stay. `current` answers a listed row with what is known of it
 * since: a file sent here is read again until it is ready.
 */
export function useKeptUploads(ws: string, update: (change: (rows: Media[]) => Media[]) => void) {
  const [notKept, setNotKept] = useState<ReadonlyMap<string, string>>(new Map());
  const expired = useSignIn();
  const { facts, expect } = useArrivals(ws, (row) =>
    update((rows) => (rows.some((one) => one.id === row.id) ? rows : [row, ...rows])),
  );
  const keep = async (id: string, name: string) => {
    try {
      await keepFile(ws, id);
      setNotKept((now) => new Map([...now].filter(([other]) => other !== id)));
    } catch (error) {
      if (asApiError(error).state === "session_expired") expired();
      else setNotKept((now) => new Map(now).set(id, name));
    }
    expect(id);
  };
  const uploader = useUploader(ws, (id, _mime, _duplicate, name) => void keep(id, name));
  const current = useCallback(
    (row: Media): Media => {
      const read = facts.get(row.id);
      return read && !isSettled(row.state) && isSettled(read.state) ? read : row;
    },
    [facts],
  );
  return { uploader, notKept: [...notKept], current };
}

export function UploadButton({ onPick }: { onPick: (files: File[]) => void }) {
  return (
    <FileTrigger
      allowsMultiple
      acceptedFileTypes={["image/*", "video/*"]}
      onSelect={(picked) => picked && onPick([...picked])}
    >
      <Button rank="primary" data-testid="media-upload">
        <Trans id="composer.media.upload">Upload files</Trans>
      </Button>
    </FileTrigger>
  );
}

/** The files that arrived but are not marked as kept, by name. */
export function NotKept({ files }: { files: readonly (readonly [id: string, name: string])[] }) {
  const prefs = useFormatPrefs();
  if (files.length === 0) return null;
  const days = formatNumber(30, prefs);
  return (
    <div data-testid="media-not-kept" role="alert" className="text-danger">
      <p>
        <Trans id="media.upload.not_kept">
          Uploaded, but not kept. Open each file below and choose “Keep this file”, or it may be removed after{" "}
          {days} days.
        </Trans>
      </p>
      <ul className="wrap-anywhere">
        {files.map(([id, name]) => (
          <li key={id}>
            <DirText>{name}</DirText>
          </li>
        ))}
      </ul>
    </div>
  );
}
