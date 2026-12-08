import { Trans, useLingui } from "@lingui/react/macro";
import { type FormEvent, useState } from "react";
import type { ZodType } from "zod";
import { useLoad } from "../../../account/use-load";
import { ApiError, request, requestPages, uuidv7 } from "../../../http/client";
import { Button } from "../../../ui/button";
import { DirText } from "../../../ui/dir-text";
import { ErrorPanel } from "../../../ui/error-panel";
import { LoadingStatus } from "../../../ui/loading-status";
import { TextArea } from "../../../ui/text-area";
import { TextField } from "../../../ui/text-field";
import { DeleteAsk, LoadFailure, SaveFailure } from "./helper-parts";
import {
  deletedAnswer,
  type GroupRow,
  groupList,
  helperBase,
  type SnippetRow,
  savedAnswer,
  snippetFull,
  snippetList,
  tagsLine,
  variableToken,
} from "./helpers-data";

export type TextKind = "snippet" | "signature" | "variable" | "group";

interface Item {
  id: string;
  name: string;
  /** What the list shows under the name: a preview of the body, the value, or the tags. */
  shown: string;
  version: number;
}

interface Fields {
  id: string | null;
  version: number | null;
  name: string;
  text: string;
}

const pathOf = (kind: TextKind) => (kind === "group" ? "hashtag-groups" : "snippets");

function useRows(workspace: string, kind: TextKind) {
  const url = `${helperBase(workspace)}/${pathOf(kind)}?limit=100`;
  const schema: ZodType<(SnippetRow | GroupRow)[]> = kind === "group" ? groupList : snippetList;
  const loaded = useLoad(schema, url, 0, requestPages);
  const data = loaded.state.status === "done" ? loaded.state.data : [];
  const rows = data.flatMap((row): Item[] => {
    if ("tags" in row)
      return [{ id: row.id, name: row.name, shown: tagsLine(row.tags), version: row.version }];
    return row.kind === kind
      ? [{ id: row.id, name: row.name, shown: row.body_preview, version: row.version }]
      : [];
  });
  return { state: loaded.state, rows, reload: loaded.reload };
}

const bodyOf = (kind: TextKind, form: Fields) =>
  kind === "group"
    ? { name: form.name, tags: form.text.split(/[\s,]+/).filter((tag) => tag !== "") }
    : { kind, name: form.name, body: form.text };

function useWords(kind: TextKind) {
  const { t } = useLingui();
  return {
    list: {
      snippet: t({ id: "composer.helpers.snippet.list", message: "Snippets" }),
      signature: t({ id: "composer.helpers.signature.list", message: "Signatures" }),
      variable: t({ id: "composer.helpers.variable.list", message: "Variables" }),
      group: t({ id: "composer.helpers.group.list", message: "Hashtag groups" }),
    }[kind],
    text: {
      snippet: t({ id: "composer.helpers.text.body", message: "Text" }),
      signature: t({ id: "composer.helpers.text.body", message: "Text" }),
      variable: t({ id: "composer.helpers.variable.value", message: "Value" }),
      group: t({ id: "composer.helpers.group.tags", message: "Hashtags, separated by spaces" }),
    }[kind],
    name: t({ id: "composer.helpers.name", message: "Name" }),
  };
}

function Form({
  kind,
  workspace,
  start,
  onDone,
  onCancel,
}: {
  kind: TextKind;
  workspace: string;
  start: Fields;
  onDone: () => void;
  onCancel: () => void;
}) {
  const { t } = useLingui();
  const words = useWords(kind);
  const [form, setForm] = useState(start);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ApiError | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setFailure(null);
    const base = `${helperBase(workspace)}/${pathOf(kind)}`;
    const body = bodyOf(kind, form);
    try {
      await request(savedAnswer, form.id === null ? base : `${base}/${form.id}`, {
        method: form.id === null ? "POST" : "PUT",
        body: form.version === null ? body : { ...body, version: form.version },
        idempotencyKey: uuidv7(),
      });
      onDone();
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setFailure(error);
      setBusy(false);
    }
  };
  const change = (text: string) => setForm({ ...form, text });
  return (
    <form onSubmit={(event) => void submit(event)} className="flex flex-col gap-3" data-testid="helper-form">
      <TextField
        label={words.name}
        testId="helper-name"
        {...(kind === "variable"
          ? { placeholder: t({ id: "composer.ph.variable", message: "first_name" }) }
          : {})}
        value={form.name}
        onChange={(name) => setForm({ ...form, name })}
        {...(kind === "variable" ? { ltr: true } : {})}
      />
      {kind === "variable" ? (
        <TextField testId="helper-text" label={words.text} value={form.text} onChange={change} />
      ) : (
        <TextArea testId="helper-text" label={words.text} value={form.text} onChange={change} rows={4} />
      )}
      {failure ? <SaveFailure error={failure} /> : null}
      <div className="flex flex-wrap gap-3">
        <Button type="submit" data-testid="helper-save" busy={busy} aria-disabled={busy}>
          <Trans id="composer.helpers.save">Save</Trans>
        </Button>
        <Button data-testid="helper-cancel" onPress={onCancel}>
          <Trans id="composer.helpers.cancel">Cancel</Trans>
        </Button>
      </div>
    </form>
  );
}

function ItemRow({
  item,
  canEdit,
  on,
}: {
  item: Item;
  canEdit: boolean;
  on: { insert: () => void; edit: () => void; remove: () => void };
}) {
  return (
    <li data-testid="helper-row" className="flex flex-col gap-2 border-b border-border pb-3">
      <span className="flex min-w-0 flex-col">
        <DirText>{item.name}</DirText>
        <span className="text-sm text-text-muted wrap-anywhere" dir="auto">
          {item.shown}
        </span>
      </span>
      <span className="flex flex-wrap gap-2">
        <Button data-testid="helper-insert" onPress={on.insert}>
          <Trans id="composer.helpers.insert">Insert</Trans>
        </Button>
        {canEdit ? (
          <>
            <Button data-testid="helper-edit" onPress={on.edit}>
              <Trans id="composer.helpers.edit">Change</Trans>
            </Button>
            <Button data-testid="helper-delete" onPress={on.remove}>
              <Trans id="composer.helpers.delete">Delete</Trans>
            </Button>
          </>
        ) : null}
      </span>
    </li>
  );
}

type Mode = { kind: "list" } | { kind: "form"; start: Fields } | { kind: "delete"; item: Item };
function Loading({ retry }: { retry: () => void }) {
  return (
    <LoadingStatus shape="rows" label={<Trans id="composer.helpers.loading">Loading</Trans>} retry={retry} />
  );
}

const BLANK: Fields = { id: null, version: null, name: "", text: "" };

/** One kind of saved text: the list with what to insert, and a person who may edit adds, changes and deletes. */
export function TextPanel({
  kind,
  workspace,
  canEdit,
  onInsert,
  onChanged,
}: {
  kind: TextKind;
  workspace: string;
  canEdit: boolean;
  onInsert: (text: string) => void;
  onChanged: () => void;
}) {
  const words = useWords(kind);
  const { state, rows, reload } = useRows(workspace, kind);
  const [mode, setMode] = useState<Mode>({ kind: "list" });
  const [failure, setFailure] = useState<ApiError | null>(null);
  const back = () => setMode({ kind: "list" });
  const done = () => {
    back();
    reload();
    onChanged();
  };
  // The full text of a snippet is read when it is used or changed; the list holds only a preview.
  const fullText = async (item: Item): Promise<string> =>
    kind === "snippet" || kind === "signature"
      ? (await request(snippetFull, `${helperBase(workspace)}/snippets/${item.id}`)).body
      : item.shown;
  const guarded = async (run: () => Promise<void>) => {
    setFailure(null);
    try {
      await run();
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setFailure(error);
    }
  };
  const insert = (item: Item) =>
    guarded(async () => onInsert(kind === "variable" ? variableToken(item.name) : await fullText(item)));
  const edit = (item: Item) =>
    guarded(async () => {
      const text = kind === "group" ? item.shown.replaceAll("#", "") : await fullText(item);
      setMode({ kind: "form", start: { id: item.id, version: item.version, name: item.name, text } });
    });
  const remove = async (item: Item) => {
    await request(deletedAnswer, `${helperBase(workspace)}/${pathOf(kind)}/${item.id}`, { method: "DELETE" });
    done();
  };
  if (mode.kind === "form") {
    return <Form kind={kind} workspace={workspace} start={mode.start} onDone={done} onCancel={back} />;
  }
  if (mode.kind === "delete") {
    const item = mode.item;
    return <DeleteAsk name={item.name} onConfirm={() => remove(item)} onCancel={back} />;
  }
  if (state.status === "loading") return <Loading retry={reload} />;
  if (state.status === "failed") return <LoadFailure error={state.error} onRetry={reload} />;
  return (
    <Listing
      label={words.list}
      rows={rows}
      canEdit={canEdit}
      failure={failure}
      on={{
        insert: (item) => void insert(item),
        edit: (item) => void edit(item),
        remove: (item) => setMode({ kind: "delete", item }),
        add: () => setMode({ kind: "form", start: BLANK }),
      }}
    />
  );
}

interface ListingActions {
  insert: (item: Item) => void;
  edit: (item: Item) => void;
  remove: (item: Item) => void;
  add: () => void;
}

function Listing({
  label,
  rows,
  canEdit,
  failure,
  on,
}: {
  label: string;
  rows: readonly Item[];
  canEdit: boolean;
  failure: ApiError | null;
  on: ListingActions;
}) {
  return (
    <div className="flex flex-col gap-3">
      {failure ? (
        <ErrorPanel
          error={failure}
          what={<Trans id="composer.helpers.use_failed.what">We could not read this</Trans>}
          meaning={<Trans id="composer.helpers.use_failed.meaning">Nothing was inserted. Try again.</Trans>}
        />
      ) : null}
      {rows.length === 0 ? (
        <p data-testid="helper-empty">
          <Trans id="composer.helpers.empty">Nothing saved here yet.</Trans>
        </p>
      ) : (
        <ul
          aria-label={label}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: the labelled region must be reachable to scroll it
          tabIndex={0}
          className="flex max-h-72 flex-col gap-3 overflow-auto"
        >
          {rows.map((item) => (
            <ItemRow
              key={item.id}
              item={item}
              canEdit={canEdit}
              on={{ insert: () => on.insert(item), edit: () => on.edit(item), remove: () => on.remove(item) }}
            />
          ))}
        </ul>
      )}
      {canEdit ? (
        <div>
          <Button data-testid="helper-add" onPress={on.add}>
            <Trans id="composer.helpers.add">Add</Trans>
          </Button>
        </div>
      ) : null}
    </div>
  );
}
