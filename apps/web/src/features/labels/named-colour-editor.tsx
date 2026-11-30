import { Trans, useLingui } from "@lingui/react/macro";
import { LABEL_COLOURS, LABEL_LIMITS } from "@shoutory/core/content/labels";
import { type ReactNode, useState } from "react";
import { Label, Radio, RadioGroup } from "react-aria-components";
import type { ZodType } from "zod";
import { ApiError, keyedPost, request } from "../../http/client";
import { useOnline } from "../../shell/offline-banner";
import { Button } from "../../ui/button";
import { Dialog } from "../../ui/dialog";
import { ErrorPanel } from "../../ui/error-panel";
import { TextField } from "../../ui/text-field";
import { ColourDot, useColourNames } from "./label-chip";
import { type Colour, colourSchema, LIMIT_REASONS, NAME_TAKEN } from "./label-data";

// The editor of a label and of a campaign: a name and one of the named colours. A saved one is sent back at the version
// it was read at, so a change made meanwhile is refused and never overwritten.
export interface Named {
  id: string;
  name: string;
  colour: Colour;
  version: number;
}

/** The colour choice: named swatches in a radio group, never a free picker. */
function ColourChoice({ value, onChange }: { value: Colour; onChange: (colour: Colour) => void }) {
  const names = useColourNames();
  return (
    <RadioGroup
      value={value}
      onChange={(next) => onChange(colourSchema.parse(next))}
      data-testid="colour-choice"
      className="flex flex-col gap-2"
    >
      <Label className="text-sm font-medium">
        <Trans id="labels.editor.colour">Colour</Trans>
      </Label>
      <div className="flex flex-wrap gap-2">
        {LABEL_COLOURS.map((key) => (
          <Radio
            key={key}
            value={key}
            data-testid={`colour-${key}`}
            className="flex min-h-11 items-center gap-2 rounded-md border border-border px-3 outline-offset-2 data-[focus-visible]:outline-2 data-[focus-visible]:outline-focus data-[selected]:border-2 data-[selected]:border-text"
          >
            <ColourDot colour={key} large />
            <span className="text-sm">{names[key]}</span>
          </Radio>
        ))}
      </div>
    </RadioGroup>
  );
}

function SaveFailure({ error }: { error: ApiError }) {
  const reason = String(error.details?.reason ?? "");
  const limit = LABEL_LIMITS.perWorkspace;
  let meaning: ReactNode = (
    <Trans id="labels.editor.failed.meaning">Nothing was changed. Check the name and try again.</Trans>
  );
  if (NAME_TAKEN.includes(reason)) {
    meaning = <Trans id="labels.editor.failed.taken">That name is already used. Choose another name.</Trans>;
  } else if (reason === "version_changed") {
    meaning = (
      <Trans id="labels.editor.failed.stale">
        Someone changed this since you opened it. The latest version is loaded. Check it, then save again.
      </Trans>
    );
  } else if (LIMIT_REASONS.includes(reason)) {
    meaning = (
      <Trans id="labels.editor.failed.limit">
        The limit of {limit} is reached. Delete or archive one you no longer use, then try again.
      </Trans>
    );
  }
  return (
    <ErrorPanel
      focusOnMount
      error={error}
      what={<Trans id="labels.editor.failed.what">We could not save this</Trans>}
      meaning={meaning}
    />
  );
}

function useSave<T>(args: {
  path: string;
  item: Named | null;
  schema: ZodType<T>;
  draft: { name: string; colour: Colour };
  onSaved: (saved: T) => void;
  onStale: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ApiError | null>(null);
  const [post] = useState(keyedPost);
  const { path, item, schema, draft, onSaved, onStale } = args;
  const save = async () => {
    setBusy(true);
    setFailure(null);
    try {
      onSaved(
        item === null
          ? await post(schema, path, draft)
          : await request(schema, `${path}/${item.id}`, {
              method: "PUT",
              body: { ...draft, version: item.version },
            }),
      );
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setFailure(error);
      setBusy(false);
      if (error.details?.reason === "version_changed") onStale();
    }
  };
  return { busy, failure, save };
}

export function NamedColourEditor<T>({
  workspace,
  kind,
  item,
  schema,
  maxLength,
  title,
  onClose,
  onSaved,
  onStale,
}: {
  workspace: string;
  kind: "labels" | "campaigns";
  /** The one being changed, or null for a new one. */
  item: Named | null;
  schema: ZodType<T>;
  maxLength: number;
  title: ReactNode;
  onClose: () => void;
  onSaved: (saved: T) => void;
  /** The one being changed was changed by someone else: the list is read again and `item` follows it. */
  onStale: () => void;
}) {
  const { t } = useLingui();
  const online = useOnline();
  const [draft, setDraft] = useState<{ name: string; colour: Colour }>({
    name: item?.name ?? "",
    colour: item?.colour ?? "blue",
  });
  const path = `/api/v1/workspaces/${workspace}/${kind}`;
  const { busy, failure, save } = useSave({ path, item, schema, draft, onSaved, onStale });
  const ready = draft.name.trim() !== "";
  return (
    <Dialog isOpen locked={busy} onOpenChange={(open) => !open && onClose()} title={title}>
      <div className="flex flex-col gap-4" data-testid="named-editor">
        <TextField
          label={t({ id: "labels.editor.name", message: "Name" })}
          testId="named-name"
          value={draft.name}
          onChange={(name) => setDraft((now) => ({ ...now, name }))}
          maxLength={maxLength}
        />
        <ColourChoice value={draft.colour} onChange={(colour) => setDraft((now) => ({ ...now, colour }))} />
        {failure === null ? null : <SaveFailure error={failure} />}
        <div className="flex flex-wrap justify-end gap-3">
          <Button onPress={onClose}>
            <Trans id="labels.editor.cancel">Cancel</Trans>
          </Button>
          <Button
            data-testid="named-save"
            busy={busy}
            aria-disabled={!ready || busy || !online}
            {...(online
              ? {}
              : { reason: t({ id: "auth.offline", message: "You are offline. This needs the server." }) })}
            {...(ready ? { onPress: () => void save() } : {})}
          >
            <Trans id="labels.editor.save">Save</Trans>
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
