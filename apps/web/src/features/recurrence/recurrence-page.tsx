import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { useParams } from "react-router";
import { z } from "zod";
import { readZone } from "../../account/prefs";
import { useLoad } from "../../account/use-load";
import { requestPages } from "../../http/client";
import { formatNumber } from "../../i18n/i18n";
import { NotFoundPage } from "../../pages/system-pages";
import { isUnknownWorkspace, useCanEditPosts, useShellData } from "../../shell/shell-data";
import { Button } from "../../ui/button";
import { EmptyState } from "../../ui/empty-state";
import { ErrorPanel } from "../../ui/error-panel";
import { LoadingStatus } from "../../ui/loading-status";
import { useFormatPrefs } from "../../ui/localized";
import { PageHead } from "../../ui/page-head";
import { RecurrenceCard } from "./recurrence-card";
import { type DraftRow, draftRowSchema, type Rule, ruleSchema } from "./recurrence-data";
import { RecurrenceEditor, type Saved } from "./recurrence-editor";

// The workspace's recurring posts: each rule with its next five dates, what a pause or an edit removes, and the form. A
// viewer reads; a member with posts.edit also makes, changes, pauses and resumes them.
export const ruleList = z.array(ruleSchema);
const draftList = z.array(draftRowSchema);

type Editing = { rule: Rule | null } | null;
type Notice =
  | { kind: "created" }
  | { kind: "replaced"; count: number }
  | { kind: "paused"; count: number }
  | { kind: "resumed" }
  | { kind: "deleted" };

function NoticeLine({ notice }: { notice: Notice }) {
  const { t } = useLingui();
  const count = "count" in notice ? notice.count : 0;
  const shown = formatNumber(count, useFormatPrefs());
  const words = {
    created: t({ id: "recurring.notice.created", message: "Saved. First posts appear within a minute." }),
    resumed: t({ id: "recurring.notice.resumed", message: "Resumed. New posts appear within a minute." }),
    deleted: t({ id: "recurring.notice.deleted", message: "Recurring post deleted." }),
    replaced: t({
      id: "recurring.notice.replaced",
      message: plural(count, {
        0: "Saved. No scheduled posts were replaced. New posts appear within a minute.",
        one: "Saved. 1 scheduled post was replaced. New posts appear within a minute.",
        other: `Saved. ${shown} scheduled posts were replaced. New posts appear within a minute.`,
      }),
    }),
    paused: t({
      id: "recurring.notice.paused",
      message: plural(count, {
        0: "Paused. No scheduled posts were removed.",
        one: "Paused. 1 scheduled post was removed.",
        other: `Paused. ${shown} scheduled posts were removed.`,
      }),
    }),
  }[notice.kind];
  return (
    <p data-testid="recurring-notice" role="status">
      {words}
    </p>
  );
}

function FirstUse({ canEdit, onNew }: { canEdit: boolean; onNew: () => void }) {
  const { t } = useLingui();
  return (
    <EmptyState
      kind="first-use"
      title={<Trans id="recurring.empty.title">No recurring posts yet</Trans>}
      {...(canEdit
        ? {
            action: {
              label: t({ id: "recurring.new", message: "Make a recurring post" }),
              onPress: onNew,
              testId: "recurring-new",
            },
          }
        : {})}
    >
      <Trans id="recurring.empty.body">
        A recurring post turns a draft into a post at the same time every day, week or month. Make one and
        choose the draft to repeat.
      </Trans>
    </EmptyState>
  );
}

// What a card tells the list after a pause, a resume or a delete: the list changes and the notice says so.
function changeHandlers(
  onReplace: (saved: Rule) => void,
  onRemove: (id: string) => void,
  setNotice: (notice: Notice) => void,
) {
  return {
    onPaused: (saved: Rule, count: number) => {
      onReplace(saved);
      setNotice({ kind: "paused", count });
    },
    onResumed: (saved: Rule) => {
      onReplace(saved);
      setNotice({ kind: "resumed" });
    },
    onRemoved: (id: string) => {
      onRemove(id);
      setNotice({ kind: "deleted" });
    },
  };
}

const NewRule = ({ locked, onPress }: { locked: { reason?: string }; onPress: () => void }) => (
  <Button rank="primary" data-testid="recurring-new" onPress={onPress} {...locked}>
    <Trans id="recurring.new">Make a recurring post</Trans>
  </Button>
);

function RuleList({
  workspace,
  rules,
  drafts,
  draftsFailed,
  readingDrafts,
  canEdit,
  onReplace,
  onRemove,
  onReload,
}: {
  workspace: string;
  rules: Rule[];
  drafts: readonly DraftRow[];
  draftsFailed: boolean;
  readingDrafts: (() => void) | null;
  canEdit: boolean;
  onReplace: (saved: Rule) => void;
  onRemove: (id: string) => void;
  onReload: () => void;
}) {
  const { t } = useLingui();
  const [editing, setEditing] = useState<Editing>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const handlers = changeHandlers(onReplace, onRemove, setNotice);
  const readOnly = {
    "aria-disabled": true as const,
    reason: t({ id: "recurring.read_only", message: "You can read recurring posts but cannot change them." }),
  };
  return (
    <section className="flex flex-col gap-6" data-testid="recurring-page">
      <PageHead
        title={<Trans id="recurring.title">Recurring posts</Trans>}
        action={
          rules.length > 0 ? (
            <NewRule locked={canEdit ? {} : readOnly} onPress={() => setEditing({ rule: null })} />
          ) : null
        }
      />
      {notice === null ? null : <NoticeLine notice={notice} />}
      {draftsFailed ? (
        <p data-testid="recurring-drafts-failed" role="status" className="text-text-muted">
          <Trans id="recurring.drafts_failed">
            We could not load your drafts, so a draft cannot be chosen now. Reload the page to try again.
          </Trans>
        </p>
      ) : null}
      {rules.length === 0 ? (
        <FirstUse canEdit={canEdit} onNew={() => setEditing({ rule: null })} />
      ) : (
        <ul className="flex flex-col gap-4">
          {rules.map((rule) => (
            <RecurrenceCard
              key={rule.id}
              workspace={workspace}
              rule={rule}
              canEdit={canEdit}
              onEdit={() => setEditing({ rule })}
              onReload={onReload}
              {...handlers}
            />
          ))}
        </ul>
      )}
      {editing === null ? null : (
        <RecurrenceEditor
          workspace={workspace}
          rule={editing.rule}
          drafts={drafts}
          readingDrafts={readingDrafts}
          zone={readZone()}
          onClose={() => setEditing(null)}
          onExists={onReload}
          onSaved={(saved: Saved) => {
            onReplace(saved.rule);
            setNotice(
              saved.replaced === null ? { kind: "created" } : { kind: "replaced", count: saved.replaced },
            );
            setEditing(null);
          }}
        />
      )}
    </section>
  );
}

export function RecurrencePage() {
  const { ws = "" } = useParams();
  const shell = useShellData();
  const canEdit = useCanEditPosts(ws);
  const base = `/api/v1/workspaces/${ws}`;
  // The rule list is bounded by its cap, so one read holds all of it.
  const rules = useLoad(ruleList, `${base}/recurrence-rules`);
  const drafts = useLoad(draftList, `${base}/posts?status=draft&limit=100`, 0, requestPages);
  if (isUnknownWorkspace(shell, ws)) return <NotFoundPage />;
  if (rules.state.status === "failed") {
    return (
      <ErrorPanel
        focusOnMount
        error={rules.state.error}
        what={<Trans id="recurring.load.what">We could not load the recurring posts</Trans>}
        onRetry={rules.reload}
      />
    );
  }
  if (rules.state.status === "loading") {
    return (
      <LoadingStatus
        shape="rows"
        label={<Trans id="recurring.loading">Loading recurring posts</Trans>}
        retry={rules.reload}
        reserve="min-h-24"
      />
    );
  }
  const list = rules.state.data;
  return (
    <RuleList
      workspace={ws}
      rules={list}
      drafts={drafts.state.status === "done" ? drafts.state.data : []}
      draftsFailed={drafts.state.status === "failed"}
      readingDrafts={drafts.state.status === "loading" ? drafts.reload : null}
      canEdit={canEdit}
      onReload={rules.refresh}
      onRemove={(id) => rules.replace(list.filter((one) => one.id !== id))}
      onReplace={(saved) =>
        rules.replace(
          list.some((one) => one.id === saved.id)
            ? list.map((one) => (one.id === saved.id ? saved : one))
            : [...list, saved],
        )
      }
    />
  );
}
