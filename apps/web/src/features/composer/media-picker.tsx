import { Trans, useLingui } from "@lingui/react/macro";
import { useContext, useRef, useState } from "react";
import { FileTrigger } from "react-aria-components";
import { request } from "../../http/client";
import { Button } from "../../ui/button";
import { Card } from "../../ui/card";
import { DirText } from "../../ui/dir-text";
import { keepPlace } from "../../ui/keep-place";
import { TextField } from "../../ui/text-field";
import { asApiError, fitWords, hasThumb, kindOf, mediaSchema, rejectWords } from "../media/media";
import { type Doc, type MediaRef, mediaOf, variantKey, withMedia, withVariant } from "./composer-data";
import { EditLocked } from "./edit-lock";
import { LibraryDialog } from "./library-dialog";
import { type Facts, useFits, useMediaFacts, useStateWord } from "./media-state";
import { Uploads, useUploaderAbove } from "./uploads";
import type { Channels } from "./variant-editor";

const ALT_MAX = 2000;

function Item({
  workspace,
  medium,
  facts,
  problems,
  smaller,
  altLength,
  readOnly,
  onRemove,
  onAlt,
}: {
  workspace: string;
  medium: MediaRef;
  facts: Facts;
  problems: string[];
  /** Says which channels are sent a smaller copy. */
  smaller: string[];
  /** The longest alt text to type; zero where no channel carries it. */
  altLength: number;
  readOnly: boolean;
  onRemove: () => void;
  onAlt: (alt: string) => void;
}) {
  const { t } = useLingui();
  const stateWord = useStateWord();
  const row = facts.get(medium.media_id);
  const rejected = row?.state === "rejected";
  return (
    <Card as="li" ref={keepPlace} data-testid="media-item" className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-3">
        {row && hasThumb(row) ? (
          <img
            src={`/api/v1/workspaces/${workspace}/media/${row.id}/derivatives/thumb`}
            alt=""
            loading="lazy"
            decoding="async"
            className="size-12 rounded-sm object-cover"
          />
        ) : null}
        <span className="flex min-w-0 flex-col">
          <DirText>{row?.file_name ?? medium.media_id}</DirText>
          <span data-testid="media-state" className="text-sm text-text-muted">
            {row ? stateWord(row.state) : null}
            {rejected ? (
              <>
                {": "}
                {rejectWords(row.reject_reason)}
              </>
            ) : null}
          </span>
        </span>
        {readOnly ? null : (
          <Button data-testid="media-remove" onPress={onRemove}>
            <Trans id="composer.media.remove">Remove</Trans>
          </Button>
        )}
      </div>
      {row && kindOf(row.mime) === "image" && altLength > 0 ? (
        <TextField
          testId="media-alt"
          label={t({ id: "composer.media.alt", message: "Alt text" })}
          value={medium.alt_text ?? ""}
          maxLength={altLength}
          isReadOnly={readOnly}
          onChange={onAlt}
        />
      ) : null}
      {problems.map((problem) => (
        <p key={problem} data-testid="media-fit" className="text-sm text-danger">
          {problem}
        </p>
      ))}
      {smaller.map((note) => (
        <p key={note} data-testid="media-fitted" className="text-sm text-text-muted">
          {note}
        </p>
      ))}
    </Card>
  );
}

interface FilesArgs {
  workspace: string;
  doc: Doc;
  onUpdate: (change: (doc: Doc) => Doc) => void;
  tab: string;
  channels: Channels;
}

// The list of the tab, its edits (made on the latest document, so two uploads that end together both stay), where
// each file fits and what the channel's limit leaves.
function useFiles({ workspace, doc, onUpdate, tab, channels }: FilesArgs) {
  const variant = doc.variants.find((one) => variantKey(one) === tab);
  const listIn = (now: Doc): MediaRef[] => {
    const own = now.variants.find((one) => variantKey(one) === tab);
    return own ? mediaOf(now, own) : now.baseMedia;
  };
  const list = listIn(doc);
  const used = [...doc.baseMedia, ...doc.variants.flatMap((one) => mediaOf(doc, one))];
  const { facts, remember } = useMediaFacts(workspace, [...new Set(used.map((one) => one.media_id))]);
  const fits = useFits(
    workspace,
    list.map((one) => one.media_id),
  );
  const mimes = useRef(new Map<string, string>());
  const how = {
    kindOf: (id: string) => kindOf(facts.get(id)?.mime ?? mimes.current.get(id) ?? "image/png"),
    providerOf: channels.providerOf,
  };
  const edit = (change: (list: MediaRef[]) => MediaRef[]) =>
    onUpdate((now) => withMedia(now, tab, change(listIn(now)), how));
  // `alt` is the file's default text, which the post then holds as its own; unknown leaves it to the server.
  const add = (id: string, mime: string, alt: string | null | undefined) => {
    mimes.current.set(id, mime);
    const medium = { media_id: id, ...(alt === undefined ? {} : { alt_text: alt }), crop: null };
    edit((now) => (now.some((one) => one.media_id === id) ? now : [...now, medium]));
  };
  const limit = variant ? channels.providerOf(variant.channelId)?.limits.media_max_count : undefined;
  const channelsHere = variant ? [variant.channelId] : doc.variants.map((one) => one.channelId);
  return {
    list,
    facts,
    remember,
    edit,
    add,
    limit,
    ...useFileNotes(channelsHere, fits, channels),
    full: limit !== undefined && list.length >= limit,
  };
}

// An uploaded file the workspace already had brings its default text; a new one has none. A file that cannot be read
// is added with the text left out.
function useUploadInto(workspace: string, add: Files["add"]) {
  const into = (id: string, mime: string, duplicate: boolean) => {
    if (!duplicate) return add(id, mime, null);
    request(mediaSchema, `/api/v1/workspaces/${workspace}/media/${id}`).then(
      (row) => add(id, mime, row.alt_text),
      (error: unknown) => {
        asApiError(error);
        add(id, mime, undefined);
      },
    );
  };
  // The newest one while the tab is open, so a file that ends later adds itself to the newest document.
  const latest = useRef(into);
  latest.current = into;
  return (id: string, mime: string, duplicate: boolean) => latest.current(id, mime, duplicate);
}

// Each channel carries its own length of alt text, some none: the field takes the longest of those that do.
function altLengthOf(ids: readonly string[], channels: Channels): number {
  const lengths = ids.map((id) => channels.providerOf(id)?.limits.alt_length ?? ALT_MAX);
  return lengths.length === 0 ? ALT_MAX : Math.min(Math.max(...lengths), ALT_MAX);
}

// What the channels of this tab say about one file.
function useFileNotes(ids: readonly string[], fits: ReturnType<typeof useFits>, channels: Channels) {
  const { t } = useLingui();
  const problemsOf = (id: string): string[] =>
    ids.flatMap((channel) => {
      const fit = fits.get(id)?.get(channel);
      const name = channels.nameOf(channel);
      return fit && !fit.ok
        ? [
            t({
              id: "composer.media.fit",
              message: `${name} cannot use this file: ${fitWords(fit.reason)}`,
            }),
          ]
        : [];
    });
  const smallerOf = (id: string): string[] =>
    ids.flatMap((channel) => {
      const name = channels.nameOf(channel);
      return fits.get(id)?.get(channel)?.fitted
        ? [t({ id: "composer.media.fitted", message: `${name} is sent a smaller copy of this picture.` })]
        : [];
    });
  return { problemsOf, smallerOf, altLength: altLengthOf(ids, channels) };
}

type Files = ReturnType<typeof useFiles>;

interface ItemsProps {
  workspace: string;
  files: Files;
  readOnly: boolean;
  onRemoved: (mediaId: string) => void;
}

function Items({ workspace, files, readOnly, onRemoved }: ItemsProps) {
  const { list, edit } = files;
  return (
    <ul className="flex flex-col gap-2">
      {list.map((medium) => (
        <Item
          key={medium.media_id}
          workspace={workspace}
          medium={medium}
          facts={files.facts}
          problems={files.problemsOf(medium.media_id)}
          smaller={files.smallerOf(medium.media_id)}
          altLength={files.altLength}
          readOnly={readOnly}
          onRemove={() => {
            edit((now) => now.filter((one) => one.media_id !== medium.media_id));
            onRemoved(medium.media_id);
          }}
          onAlt={(alt) =>
            edit((now) =>
              now.map((one) =>
                one.media_id === medium.media_id ? { ...one, alt_text: alt === "" ? null : alt } : one,
              ),
            )
          }
        />
      ))}
    </ul>
  );
}

/** The files of the tab being edited: added from the library or uploaded, with where each one fits. */
export function MediaSection(props: FilesArgs & { readOnly: boolean }) {
  const { t } = useLingui();
  const { workspace, doc, onUpdate } = props;
  const locked = useContext(EditLocked);
  const readOnly = props.readOnly || locked;
  const [browsing, setBrowsing] = useState(false);
  const variant = doc.variants.find((one) => variantKey(one) === props.tab);
  const files = useFiles(props);
  const uploader = useUploaderAbove();
  const into = useUploadInto(workspace, files.add);
  const full = files.full
    ? t({ id: "composer.media.full", message: `This channel takes up to ${files.limit} files.` })
    : undefined;
  return (
    <section aria-labelledby="composer-media" className="flex flex-col gap-3">
      <h3 id="composer-media" className="font-medium">
        <Trans id="composer.media.title">Files</Trans>
      </h3>
      {variant && variant.mediaOverride === null ? (
        <p className="text-sm text-text-muted">
          <Trans id="composer.media.same">Same files as the base</Trans>
        </p>
      ) : null}
      <Items workspace={workspace} files={files} readOnly={readOnly} onRemoved={uploader.forget} />
      {readOnly ? null : (
        <div className="flex flex-wrap items-start gap-3">
          <Button
            data-testid="media-add-library"
            aria-disabled={full !== undefined}
            {...(full === undefined ? {} : { reason: full })}
            onPress={() => setBrowsing(true)}
          >
            <Trans id="composer.media.library">Add from your files</Trans>
          </Button>
          <FileTrigger
            allowsMultiple
            acceptedFileTypes={["image/*", "video/*"]}
            onSelect={(picked) => picked && void uploader.add([...picked], into)}
          >
            <Button data-testid="media-upload">
              <Trans id="composer.media.upload">Upload files</Trans>
            </Button>
          </FileTrigger>
          {variant && variant.mediaOverride !== null ? (
            <Button
              data-testid="media-reset"
              onPress={() =>
                onUpdate((now) => withVariant(now, variantKey(variant), { mediaOverride: null }))
              }
            >
              <Trans id="composer.media.reset">Use the base files</Trans>
            </Button>
          ) : null}
        </div>
      )}
      <Uploads entries={uploader.entries} onRetry={uploader.retry} />
      {browsing ? (
        <LibraryDialog
          workspace={workspace}
          chosen={files.list.map((one) => one.media_id)}
          onAdd={(row) => {
            files.remember(row);
            files.add(row.id, row.mime, row.alt_text);
            setBrowsing(false);
          }}
          onClose={() => setBrowsing(false)}
        />
      ) : null}
    </section>
  );
}
