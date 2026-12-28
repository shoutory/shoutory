import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { FileTrigger } from "react-aria-components";
import { Button } from "../../ui/button";
import { DirText } from "../../ui/dir-text";
import { keepPlace } from "../../ui/keep-place";
import { LibraryDialog } from "../composer/library-dialog";
import { useMediaFacts, useUploader } from "../composer/media-state";
import { Uploads } from "../composer/uploads";

const idsOf = (cell: string): string[] =>
  cell
    .split(";")
    .map((id) => id.trim())
    .filter((id) => id !== "");

/** The files a row names, with the two ways to add one: from the workspace's library or from the device. */
export function RowFiles({
  workspace,
  value,
  onChange,
}: {
  workspace: string;
  /** The row's media cell: ids joined by semicolons. */
  value: string;
  onChange: (value: string) => void;
}) {
  const { t } = useLingui();
  const [browsing, setBrowsing] = useState(false);
  const ids = idsOf(value);
  const { facts, remember } = useMediaFacts(workspace, ids);
  const add = (id: string) => onChange(ids.includes(id) ? value : [...ids, id].join(";"));
  const uploader = useUploader(workspace, add);
  return (
    <div className="flex flex-col gap-2">
      <ul data-testid="import-edit-media" className="flex flex-col gap-1">
        {ids.map((id) => {
          const name = facts.get(id)?.file_name ?? id;
          return (
            <li ref={keepPlace} key={id} className="flex flex-wrap items-center gap-3">
              <DirText>{name}</DirText>
              <Button
                data-testid="import-edit-media-remove"
                aria-label={t({ id: "import.edit.media_remove_named", message: `Remove ${name}` })}
                onPress={() => onChange(ids.filter((one) => one !== id).join(";"))}
              >
                <Trans id="import.edit.media_remove">Remove</Trans>
              </Button>
            </li>
          );
        })}
      </ul>
      <div className="flex flex-wrap items-start gap-3">
        <Button data-testid="import-edit-library" onPress={() => setBrowsing(true)}>
          <Trans id="import.edit.library">Add from your files</Trans>
        </Button>
        <FileTrigger
          allowsMultiple
          acceptedFileTypes={["image/*", "video/*"]}
          onSelect={(picked) => picked && void uploader.add([...picked])}
        >
          <Button data-testid="import-edit-upload">
            <Trans id="import.edit.upload">Upload files</Trans>
          </Button>
        </FileTrigger>
      </div>
      <Uploads entries={uploader.entries} onRetry={uploader.retry} />
      {browsing ? (
        <LibraryDialog
          workspace={workspace}
          chosen={ids}
          onAdd={(row) => {
            remember(row);
            add(row.id);
            setBrowsing(false);
          }}
          onClose={() => setBrowsing(false)}
        />
      ) : null}
    </div>
  );
}
