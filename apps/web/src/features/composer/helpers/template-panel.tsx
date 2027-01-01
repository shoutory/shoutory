import { Trans, useLingui } from "@lingui/react/macro";
import type { Draft } from "@shoutory/core/content";
import { type FormEvent, useState } from "react";
import { useLoad } from "../../../account/use-load";
import { ApiError, keyedPost, request, requestPages, uuidv7 } from "../../../http/client";
import { Button } from "../../../ui/button";
import { DirText } from "../../../ui/dir-text";
import { ErrorPanel } from "../../../ui/error-panel";
import { ListSearch } from "../../../ui/list-search";
import { LoadingStatus } from "../../../ui/loading-status";
import { TextField } from "../../../ui/text-field";
import { filingSchema } from "../../labels/label-data";
import { DeleteAsk, LoadFailure, SaveFailure } from "./helper-parts";
import {
  deletedAnswer,
  helperBase,
  madeDraft,
  savedAnswer,
  type TemplateRow,
  templateList,
} from "./helpers-data";

export interface Made {
  id: string;
  dropped: string[];
}

function NameForm({
  initial,
  label,
  onSubmit,
  onCancel,
}: {
  initial: string;
  label: string;
  onSubmit: (name: string) => Promise<void>;
  onCancel?: () => void;
}) {
  const [name, setName] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ApiError | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setFailure(null);
    try {
      await onSubmit(name);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setFailure(error);
    }
    setBusy(false);
  };
  return (
    <form
      onSubmit={(event) => void submit(event)}
      className="flex flex-col gap-3"
      data-testid="template-form"
    >
      <TextField label={label} testId="template-name" value={name} onChange={setName} />
      {failure ? <SaveFailure error={failure} /> : null}
      <div className="flex flex-wrap gap-3">
        <Button type="submit" data-testid="template-save" busy={busy} aria-disabled={busy}>
          <Trans id="composer.helpers.save">Save</Trans>
        </Button>
        {onCancel ? (
          <Button data-testid="template-cancel" onPress={onCancel}>
            <Trans id="composer.helpers.cancel">Cancel</Trans>
          </Button>
        ) : null}
      </div>
    </form>
  );
}

function Row({
  row,
  canEdit,
  busy,
  on,
}: {
  row: TemplateRow;
  canEdit: boolean;
  busy: boolean;
  on: { use: () => void; rename: () => void; remove: () => void };
}) {
  return (
    <li data-testid="template-row" className="flex flex-col gap-2 border-b border-border pb-3">
      <span className="flex min-w-0 flex-col">
        <DirText>{row.name}</DirText>
        <span className="text-sm text-text-muted wrap-anywhere" dir="auto">
          {row.text_preview}
        </span>
      </span>
      <span className="flex flex-wrap gap-2">
        <Button data-testid="template-use" busy={busy} aria-disabled={!canEdit || busy} onPress={on.use}>
          <Trans id="composer.helpers.template.use">Start a draft</Trans>
        </Button>
        {canEdit ? (
          <>
            <Button data-testid="template-rename" onPress={on.rename}>
              <Trans id="composer.helpers.template.rename">Rename</Trans>
            </Button>
            <Button rank="danger" data-testid="template-delete" onPress={on.remove}>
              <Trans id="composer.helpers.delete">Delete</Trans>
            </Button>
          </>
        ) : null}
      </span>
    </li>
  );
}

type Mode = { kind: "list" } | { kind: "rename"; row: TemplateRow } | { kind: "delete"; row: TemplateRow };

function useTemplates(
  workspace: string,
  postId: string | undefined,
  onApplied: (made: Made) => void,
  onChanged: () => void,
) {
  const base = `${helperBase(workspace)}/templates`;
  const [q, setQ] = useState("");
  const query = new URLSearchParams({ limit: "100", ...(q === "" ? {} : { q }) });
  const { state, reload, pending } = useLoad(templateList, `${base}?${query}`, 0, requestPages);
  const [post] = useState(keyedPost);
  const [using, setUsing] = useState<string | null>(null);
  const [failure, setFailure] = useState<ApiError | null>(null);
  const use = async (row: TemplateRow) => {
    if (using !== null) return;
    setUsing(row.id);
    setFailure(null);
    try {
      const made = await post(madeDraft, `${base}/${row.id}/apply`, {});
      onApplied({ id: made.id, dropped: made.dropped });
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setFailure(error);
    }
    setUsing(null);
  };
  const changed = () => {
    reload();
    onChanged();
  };
  const rename = async (row: TemplateRow, name: string) => {
    await request(savedAnswer, `${base}/${row.id}`, { method: "PUT", body: { name, version: row.version } });
    changed();
  };
  const create = async (name: string, draft: Draft) => {
    const filing =
      postId === undefined ? null : await request(filingSchema, `${helperBase(workspace)}/posts/${postId}`);
    const label_ids = filing?.labels.map((label) => label.id) ?? [];
    await request(savedAnswer, base, {
      method: "POST",
      // The post is named so that the server can keep its AI marks on the template.
      body: {
        name,
        draft,
        label_ids,
        ...(postId !== undefined && draft.variants.some((one) => one.ai_assisted) ? { post_id: postId } : {}),
      },
      idempotencyKey: uuidv7(),
    });
    changed();
  };
  const remove = async (row: TemplateRow) => {
    await request(deletedAnswer, `${base}/${row.id}`, { method: "DELETE" });
    changed();
  };
  return {
    state,
    reload,
    using,
    failure,
    use,
    rename,
    create,
    remove,
    search: { q, pending, onSearch: setQ },
  };
}

// A template being renamed or asked about before it is deleted; either way the list comes back when it is done.
function Editing({
  mode,
  rename,
  remove,
  back,
}: {
  mode: Exclude<Mode, { kind: "list" }>;
  rename: (row: TemplateRow, name: string) => Promise<void>;
  remove: (row: TemplateRow) => Promise<void>;
  back: () => void;
}) {
  const { t } = useLingui();
  const row = mode.row;
  if (mode.kind === "rename") {
    return (
      <NameForm
        initial={row.name}
        label={t({ id: "composer.helpers.name", message: "Name" })}
        onSubmit={async (name) => {
          await rename(row, name);
          back();
        }}
        onCancel={back}
      />
    );
  }
  return (
    <DeleteAsk
      name={row.name}
      onConfirm={async () => {
        await remove(row);
        back();
      }}
      onCancel={back}
    />
  );
}

/** The workspace's templates: each starts a new draft, and the post on screen can be saved as another. */
export function TemplatePanel({
  workspace,
  postId,
  canEdit,
  draft,
  onApplied,
  onChanged,
}: {
  workspace: string;
  /** The saved post on screen, whose labels the new template keeps; none for a new post. */
  postId: string | undefined;
  canEdit: boolean;
  /** The post on screen, to save as a template; none while no channel is picked. */
  draft: Draft | null;
  onApplied: (made: Made) => void;
  onChanged: () => void;
}) {
  const { t } = useLingui();
  const templates = useTemplates(workspace, postId, onApplied, onChanged);
  const [mode, setMode] = useState<Mode>({ kind: "list" });
  const { state } = templates;
  const back = () => setMode({ kind: "list" });
  if (mode.kind !== "list") {
    return <Editing mode={mode} rename={templates.rename} remove={templates.remove} back={back} />;
  }
  if (state.status === "loading") {
    return (
      <LoadingStatus
        shape="rows"
        label={<Trans id="composer.helpers.loading">Loading</Trans>}
        retry={templates.reload}
      />
    );
  }
  if (state.status === "failed") {
    const failure = <LoadFailure error={state.error} onRetry={templates.reload} />;
    if (templates.search.q === "") return failure;
    return (
      <ListSearch
        label={t({ id: "composer.helpers.template.search", message: "Search templates" })}
        testId="templates-search"
        {...templates.search}
      >
        {failure}
      </ListSearch>
    );
  }
  return (
    <div className="flex flex-col gap-4">
      {templates.failure ? (
        <ErrorPanel
          error={templates.failure}
          what={<Trans id="composer.helpers.apply_failed.what">We could not start the draft</Trans>}
        />
      ) : null}
      <SearchedRows
        rows={state.data}
        search={templates.search}
        canEdit={canEdit}
        using={templates.using}
        on={{
          use: (row) => void templates.use(row),
          rename: (row) => setMode({ kind: "rename", row }),
          remove: (row) => setMode({ kind: "delete", row }),
        }}
      />
      {canEdit && draft !== null ? (
        <NameForm
          initial=""
          label={t({ id: "composer.helpers.template.new", message: "Save this post as a template named" })}
          onSubmit={(name) => templates.create(name, draft)}
        />
      ) : null}
    </div>
  );
}

// The rows, with the search above them once there is something to search or a search is on.
function SearchedRows(props: Omit<Parameters<typeof Rows>[0], "searched"> & { search: TemplateSearch }) {
  const { t } = useLingui();
  const { search, ...rest } = props;
  if (rest.rows.length === 0 && search.q === "") return <Rows {...rest} searched={false} />;
  return (
    <ListSearch
      label={t({ id: "composer.helpers.template.search", message: "Search templates" })}
      testId="templates-search"
      {...search}
    >
      <Rows {...rest} searched={search.q !== ""} />
    </ListSearch>
  );
}

type TemplateSearch = { q: string; pending: boolean; onSearch: (q: string) => void };

function Rows({
  rows,
  canEdit,
  searched,
  using,
  on,
}: {
  rows: readonly TemplateRow[];
  canEdit: boolean;
  /** The list was searched, so an empty list means nothing matched. */
  searched: boolean;
  using: string | null;
  on: {
    use: (row: TemplateRow) => void;
    rename: (row: TemplateRow) => void;
    remove: (row: TemplateRow) => void;
  };
}) {
  const { t } = useLingui();
  if (rows.length === 0 && searched) {
    return (
      <p data-testid="templates-search-empty">
        <Trans id="composer.helpers.template.search_empty">No templates match your search.</Trans>
      </p>
    );
  }
  if (rows.length === 0) {
    return (
      <p data-testid="helper-empty">
        <Trans id="composer.helpers.empty">Nothing saved here yet.</Trans>
      </p>
    );
  }
  return (
    <ul
      aria-label={t({ id: "composer.helpers.template.list", message: "Templates" })}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: the labelled region must be reachable to scroll it
      tabIndex={0}
      className="flex max-h-72 flex-col gap-3 overflow-auto"
    >
      {rows.map((row) => (
        <Row
          key={row.id}
          row={row}
          canEdit={canEdit}
          busy={using === row.id}
          on={{ use: () => on.use(row), rename: () => on.rename(row), remove: () => on.remove(row) }}
        />
      ))}
    </ul>
  );
}
