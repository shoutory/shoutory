import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { useNavigate, useParams } from "react-router";
import { z } from "zod";
import { useLoad } from "../../account/use-load";
import { requestPages } from "../../http/client";
import { NotFoundPage } from "../../pages/system-pages";
import { useOnline } from "../../shell/offline-banner";
import { isUnknownWorkspace, useCanEditPosts, useShellData } from "../../shell/shell-data";
import { Button } from "../../ui/button";
import { Card, CardActions, CardGrid, CardTitle } from "../../ui/card";
import { DirText } from "../../ui/dir-text";
import { EmptyState } from "../../ui/empty-state";
import { ErrorPanel } from "../../ui/error-panel";
import { keepPlace } from "../../ui/keep-place";
import { ListSearch } from "../../ui/list-search";
import { LoadingStatus } from "../../ui/loading-status";
import { PageHead } from "../../ui/page-head";
import { type Channel, channelSchema } from "../channels/channel-facts";
import { type Idea, ideaList } from "./ideas-data";
import { ConvertDialog, DeleteDialog, IdeaDialog } from "./ideas-dialogs";

// The workspace's ideas: a title and notes kept for later, each able to become a draft. A viewer reads; a member with
// posts.edit also adds, changes, deletes and makes drafts.
type Asking =
  | { kind: "new" }
  | { kind: "edit"; idea: Idea }
  | { kind: "convert"; idea: Idea }
  | { kind: "delete"; idea: Idea }
  | null;

const channelList = z.array(channelSchema);

function useGate(canEdit: boolean) {
  const { t } = useLingui();
  const online = useOnline();
  if (!canEdit) {
    return {
      "aria-disabled": true as const,
      reason: t({ id: "ideas.read_only", message: "You can read ideas but cannot change them." }),
    };
  }
  return online
    ? {}
    : {
        "aria-disabled": true as const,
        reason: t({ id: "auth.offline", message: "You are offline. This needs the server." }),
      };
}

function IdeaCard({
  idea,
  canEdit,
  onAsk,
}: {
  idea: Idea;
  canEdit: boolean;
  onAsk: (asking: Asking) => void;
}) {
  const { t } = useLingui();
  const gate = useGate(canEdit);
  const reason = "reason" in gate ? gate.reason : undefined;
  const ask = (kind: "convert" | "edit" | "delete") => () => onAsk({ kind, idea });
  return (
    <Card as="li" ref={keepPlace} data-testid="idea">
      <CardTitle>
        <DirText>{idea.title}</DirText>
      </CardTitle>
      {idea.body_preview === "" ? null : (
        <p className="text-text-muted wrap-anywhere" dir="auto">
          {idea.body_preview}
        </p>
      )}
      {idea.status === "converted" ? (
        <p data-testid="idea-converted" className="text-sm text-text-muted">
          <Trans id="ideas.converted">A draft was made from this idea.</Trans>
        </p>
      ) : null}
      <CardActions
        name={idea.title}
        actions={[
          {
            id: "convert",
            testId: "idea-convert",
            label: t({ id: "ideas.convert", message: "Make a draft" }),
            onAction: ask("convert"),
            reason,
          },
          {
            id: "edit",
            testId: "idea-edit",
            label: t({ id: "ideas.edit", message: "Change" }),
            onAction: ask("edit"),
            reason,
          },
          {
            id: "delete",
            testId: "idea-delete",
            label: t({ id: "ideas.delete", message: "Delete" }),
            onAction: ask("delete"),
            danger: true,
            reason,
          },
        ]}
      />
    </Card>
  );
}

function Questions({
  workspace,
  asking,
  onClose,
  onDone,
  onLost,
}: {
  workspace: string;
  asking: NonNullable<Asking>;
  onClose: () => void;
  onDone: () => void;
  onLost: () => void;
}) {
  const navigate = useNavigate();
  const channels = useLoad(
    channelList,
    `/api/v1/workspaces/${workspace}/channels?limit=100`,
    0,
    requestPages,
  );
  if (asking.kind === "new" || asking.kind === "edit") {
    return (
      <IdeaDialog
        workspace={workspace}
        idea={asking.kind === "edit" ? asking.idea : null}
        onClose={onClose}
        onSaved={onDone}
        onLost={onLost}
      />
    );
  }
  if (asking.kind === "delete") {
    return (
      <DeleteDialog
        workspace={workspace}
        idea={asking.idea}
        onClose={onClose}
        onDone={onDone}
        onLost={onLost}
      />
    );
  }
  const rows: readonly Channel[] | null = channels.state.status === "done" ? channels.state.data : null;
  return (
    <ConvertDialog
      workspace={workspace}
      idea={asking.idea}
      channels={rows}
      failure={channels.state.status === "failed" ? channels.state.error : null}
      onRetry={channels.reload}
      onClose={onClose}
      onLost={onLost}
      onMade={(made) =>
        void navigate(`/w/${workspace}/posts/${made.id}/edit`, { state: { dropped: made.dropped } })
      }
    />
  );
}

type IdeaSearch = { q: string; pending: boolean; onSearch: (q: string) => void };

function IdeaList({
  ideas,
  canEdit,
  searched,
  onClearSearch,
  onAsk,
}: {
  ideas: Idea[];
  canEdit: boolean;
  searched: boolean;
  onClearSearch: () => void;
  onAsk: (asking: Asking) => void;
}) {
  const { t } = useLingui();
  if (ideas.length === 0 && searched) {
    return (
      <EmptyState
        kind="filtered-out"
        title={<Trans id="ideas.search.empty">No ideas match your search</Trans>}
        onClearFilters={onClearSearch}
      >
        <span data-testid="ideas-search-empty">
          <Trans id="ideas.search.empty_meaning">Try other words, or fewer of them.</Trans>
        </span>
      </EmptyState>
    );
  }
  if (ideas.length === 0) {
    return (
      <EmptyState
        kind="first-use"
        title={<Trans id="ideas.empty.title">No ideas yet</Trans>}
        {...(canEdit
          ? {
              action: {
                label: t({ id: "ideas.add", message: "Add an idea" }),
                onPress: () => onAsk({ kind: "new" }),
                testId: "ideas-add",
              },
            }
          : {})}
      >
        <Trans id="ideas.empty.body">
          Keep a thought for later. When you are ready, make a draft from it for the channels you pick.
        </Trans>
      </EmptyState>
    );
  }
  return (
    <CardGrid>
      {ideas.map((idea) => (
        <IdeaCard key={idea.id} idea={idea} canEdit={canEdit} onAsk={onAsk} />
      ))}
    </CardGrid>
  );
}

// The list, with the search above it once there is something to search or a search is on.
function SearchedIdeas(props: {
  ideas: Idea[];
  canEdit: boolean;
  search: IdeaSearch;
  onAsk: (asking: Asking) => void;
}) {
  const { t } = useLingui();
  const { ideas, canEdit, search, onAsk } = props;
  const list = (
    <IdeaList
      ideas={ideas}
      canEdit={canEdit}
      searched={search.q !== ""}
      onClearSearch={() => search.onSearch("")}
      onAsk={onAsk}
    />
  );
  if (ideas.length === 0 && search.q === "") return list;
  return (
    <ListSearch
      label={t({ id: "ideas.search.label", message: "Search ideas" })}
      testId="ideas-search"
      {...search}
    >
      {list}
    </ListSearch>
  );
}

function Loaded({
  workspace,
  ideas,
  canEdit,
  search,
  onChanged,
}: {
  workspace: string;
  ideas: Idea[];
  canEdit: boolean;
  search: IdeaSearch;
  onChanged: () => void;
}) {
  const gate = useGate(canEdit);
  const [asking, setAsking] = useState<Asking>(null);
  return (
    <section className="flex flex-col gap-6" data-testid="ideas-page">
      <PageHead
        tabIndex={-1}
        data-testid="ideas-heading"
        title={<Trans id="ideas.title">Ideas</Trans>}
        action={
          ideas.length > 0 || search.q !== "" ? (
            <Button
              rank="primary"
              data-testid="ideas-add"
              onPress={() => setAsking({ kind: "new" })}
              {...gate}
            >
              <Trans id="ideas.add">Add an idea</Trans>
            </Button>
          ) : null
        }
      />
      <SearchedIdeas ideas={ideas} canEdit={canEdit} search={search} onAsk={setAsking} />
      {asking === null ? null : (
        <Questions
          workspace={workspace}
          asking={asking}
          onClose={() => setAsking(null)}
          onLost={onChanged}
          onDone={() => {
            setAsking(null);
            onChanged();
          }}
        />
      )}
    </section>
  );
}

export function IdeasPage() {
  const { ws = "" } = useParams();
  const shell = useShellData();
  const canEdit = useCanEditPosts(ws);
  // A workspace holds at most 1000 ideas, so every page is read.
  const [q, setQ] = useState("");
  const query = new URLSearchParams({ limit: "100", ...(q === "" ? {} : { q }) });
  const ideas = useLoad(ideaList, `/api/v1/workspaces/${ws}/ideas?${query}`, 0, requestPages);
  if (isUnknownWorkspace(shell, ws)) return <NotFoundPage />;
  if (ideas.state.status === "failed") {
    return (
      <ErrorPanel
        focusOnMount
        error={ideas.state.error}
        what={<Trans id="ideas.load.what">We could not load the ideas</Trans>}
        onRetry={ideas.reload}
      />
    );
  }
  if (ideas.state.status === "loading") {
    return (
      <LoadingStatus
        shape="rows"
        label={<Trans id="ideas.loading">Loading ideas</Trans>}
        retry={ideas.reload}
      />
    );
  }
  return (
    <Loaded
      workspace={ws}
      ideas={ideas.state.data}
      canEdit={canEdit}
      search={{ q, pending: ideas.pending, onSearch: setQ }}
      onChanged={ideas.refresh}
    />
  );
}
