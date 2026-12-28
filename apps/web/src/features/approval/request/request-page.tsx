import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { type RequestAnswer, requestAnswer } from "@shoutory/core/approval/view-model";
import { type ReactNode, useState } from "react";
import { Link, useParams } from "react-router";
import { readZone } from "../../../account/prefs";
import { useLoad } from "../../../account/use-load";
import { formatNumber } from "../../../i18n/i18n";
import { ForbiddenPage, NotFoundPage } from "../../../pages/system-pages";
import { isUnknownWorkspace, useCan, useShellData } from "../../../shell/shell-data";
import { Banner } from "../../../ui/banner";
import { DirText, nameList } from "../../../ui/dir-text";
import { ErrorPanel } from "../../../ui/error-panel";
import { LoadingStatus } from "../../../ui/loading-status";
import { LocalizedDateTime, useFormatPrefs } from "../../../ui/localized";
import { CommentsPanel } from "../../comments/comments-panel";
import { useNames } from "../../posts/post-names";
import { useKindWord, useStateWord } from "../approval-words";
import { ThroughApp } from "../through-app";
import { ActionBar } from "./request-actions";
import { VariantCard } from "./variant-card";

// The request screen: the request as it will publish, who decides at which step, and what the signed-in member may do next. What the
// buttons offer comes from the server's answer; this screen holds no rule about roles.

function Staleness({ ws, view }: { ws: string; view: RequestAnswer }) {
  const prefs = useFormatPrefs();
  if (view.successor_request_id !== null && view.successor_version_no !== null) {
    return (
      <Banner tone="attention">
        <Trans id="approval.stale.replaced">This request was replaced because the post changed.</Trans>{" "}
        <Link
          to={`/w/${ws}/approvals/${view.successor_request_id}`}
          className="text-link underline"
          data-testid="approval-successor"
        >
          <Trans id="approval.stale.review">
            Review version {formatNumber(view.successor_version_no, prefs)}
          </Trans>
        </Link>
      </Banner>
    );
  }
  if (!view.stale) return null;
  return (
    <Banner tone="attention">
      <span data-testid="approval-stale">
        <Trans id="approval.stale.changed">
          This post changed after it was submitted. Decisions are off until it is submitted again.
        </Trans>
      </span>{" "}
      <Link to={`/w/${ws}/posts/${view.post_id}`} className="text-link underline">
        <Trans id="approval.stale.open_post">Open the post</Trans>
      </Link>
    </Banner>
  );
}

type StepRow = RequestAnswer["steps"][number];

// Who a portal step asks and, while it waits with no working link, how a link gets to them.
function ClientStep({ ws, step, count }: { ws: string; step: StepRow; count: ReactNode }) {
  const { t } = useLingui();
  const manages = useCan(ws, "portal.manage");
  const client = t({ id: "activity.actor.client", message: "Client" });
  return (
    <>
      {nameList(step.contacts.map((one) => one.name ?? client))}
      {count}
      {step.live_grant === false ? (
        <span className="block text-text-muted" data-testid="approval-no-link">
          <Trans id="approval.step.no_link">No working link reaches them.</Trans>{" "}
          {manages ? (
            <Link
              to={`/w/${ws}/settings/share-links`}
              className="text-link underline"
              data-testid="approval-links"
            >
              <Trans id="approval.step.send_link">Send them a link</Trans>
            </Link>
          ) : (
            <span data-testid="approval-ask">
              <Trans id="approval.step.ask_for_link">Ask an Admin or an Owner to send them a link.</Trans>
            </span>
          )}
        </span>
      ) : null}
    </>
  );
}

function Steps({ ws, view }: { ws: string; view: RequestAnswer }) {
  const prefs = useFormatPrefs();
  const { t } = useLingui();
  // The count goes with the names, ahead of any note under them.
  const countOf = (step: StepRow) => (
    <>
      {" · "}
      {t({
        id: "approval.step.progress",
        message: `${formatNumber(step.approvals, prefs)} of ${formatNumber(step.min_approvals, prefs)} approvals`,
      })}
    </>
  );
  return (
    <ol className="flex flex-col gap-2" data-testid="approval-steps">
      {view.steps.map((step) => (
        <li
          key={step.step_no}
          data-testid="approval-step"
          data-current={step.step_no === view.current_step && view.state === "open"}
        >
          <strong>
            {t({ id: "approval.request.step_label", message: `Step ${formatNumber(step.step_no, prefs)}` })}
          </strong>
          {": "}
          {step.kind === "portal" ? (
            <ClientStep ws={ws} step={step} count={countOf(step)} />
          ) : step.kind === "role" ? (
            <DirText>{step.role_label ?? step.role_key ?? ""}</DirText>
          ) : step.kind === "owner_or_admin" ? (
            t({ id: "approval.step.owner_or_admin", message: "An Owner or an Admin" })
          ) : (
            nameList(
              step.approvers.map((who) =>
                who.former_member
                  ? t({ id: "approval.former_member", message: "former member" })
                  : (who.name ?? ""),
              ),
            )
          )}
          {step.kind === "portal" ? null : countOf(step)}
        </li>
      ))}
    </ol>
  );
}

type DecisionRow = RequestAnswer["decisions"][number];

function Member({ name, former }: { name: string | null; former: boolean }) {
  return former ? <Trans id="approval.former_member">former member</Trans> : <DirText>{name ?? ""}</DirText>;
}

// A client reads by the name their contact holds; one with no name is just "Client".
function Decider({ row }: { row: DecisionRow }) {
  if (!row.client)
    return <ThroughApp who={<Member name={row.name} former={row.former_member} />} via={row.via} />;
  return row.name === null ? <Trans id="activity.actor.client">Client</Trans> : <DirText>{row.name}</DirText>;
}

function HandedBy({ maker }: { maker: NonNullable<DecisionRow["handed_by"]> }) {
  return (
    <Trans id="approval.handed_by">
      , handed over by <Member name={maker.name} former={maker.former_member} />
    </Trans>
  );
}

function Decisions({ view }: { view: RequestAnswer }) {
  const { t } = useLingui();
  if (view.decisions.length === 0) return null;
  const words = {
    approve: t({ id: "approval.decision.approve", message: "approved" }),
    request_changes: t({ id: "approval.decision.changes", message: "requested changes" }),
    reject: t({ id: "approval.decision.reject", message: "rejected" }),
    comment: t({ id: "approval.decision.comment", message: "commented" }),
  };
  return (
    <ul className="flex flex-col gap-2" data-testid="approval-decisions">
      {view.decisions.map((row) => (
        <li
          key={`${row.decided_at}-${row.step_no}-${row.decision}-${row.name ?? ""}`}
          data-testid="approval-decision"
        >
          <Decider row={row} /> {words[row.decision]}
          {row.handed_by ? (
            <>
              <HandedBy maker={row.handed_by} />
              {" · "}
            </>
          ) : (
            " "
          )}
          <LocalizedDateTime value={new Date(row.decided_at)} timeZone={readZone()} />
          {row.comment ? (
            <blockquote dir="auto" className="ms-3 border-s-2 border-border ps-3">
              {row.comment}
            </blockquote>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function Header({ view }: { view: RequestAnswer }) {
  const { t } = useLingui();
  const kindWord = useKindWord();
  const stateWord = useStateWord();
  const prefs = useFormatPrefs();
  return (
    <header className="flex flex-col gap-1">
      <h1 tabIndex={-1} className="font-heading text-2xl outline-none">
        <Trans id="approval.request.title">Approval request</Trans>
      </h1>
      <p data-testid="approval-summary">
        {kindWord(view.kind)}
        {" · "}
        {t({ id: "approval.request.version", message: `version ${formatNumber(view.version_no, prefs)}` })}
        {" · "}
        <span data-testid="approval-state" data-state={view.state}>
          {stateWord(view.state, view.closed_reason)}
        </span>
      </p>
    </header>
  );
}

function Request({ ws, view, onChanged }: { ws: string; view: RequestAnswer; onChanged: () => void }) {
  const [said, setSaid] = useState<ReactNode>(null);
  const { t } = useLingui();
  const targets = view.variants.length;
  const [commentsStamp, setCommentsStamp] = useState(0);
  const canEdit = useCan(ws, "posts.edit");
  const namesOf = useNames(ws);
  const sentComment = () => {
    setCommentsStamp((now) => now + 1);
    setSaid(<Trans id="approval.comment.sent">Comment sent.</Trans>);
  };
  return (
    <div className="flex flex-col gap-5" data-testid="approval-request">
      <Header view={view} />
      <Staleness ws={ws} view={view} />
      <div role="status" data-testid="approval-said">
        {said === null ? null : (
          <Banner tone="info" announce={false}>
            {said}
          </Banner>
        )}
      </div>
      <ActionBar
        ws={ws}
        view={view}
        onDone={(message, changed) => {
          setSaid(message);
          if (changed) onChanged();
        }}
      />
      <Steps ws={ws} view={view} />
      <Decisions view={view} />
      <section
        className="flex flex-col gap-3"
        aria-label={t({ id: "approval.variants.label", message: "What will publish" })}
      >
        <h2 className="font-heading text-xl">
          {t({
            id: "approval.variants.title",
            message: plural(targets, {
              one: "What will publish: 1 target",
              other: `What will publish: ${targets} targets`,
            }),
          })}
        </h2>
        {view.variants.map((one) => (
          <VariantCard
            key={one.variant_id}
            ws={ws}
            view={one}
            commentOn={{ postId: view.post_id, versionId: view.version_id }}
            onCommentSent={sentComment}
            warningKey={namesOf(one.channel.id).warningSetting}
          />
        ))}
      </section>
      <CommentsPanel
        workspace={ws}
        postId={view.post_id}
        versionId={view.version_id}
        canEdit={canEdit}
        stamp={commentsStamp}
        onSent={sentComment}
        onApplied={onChanged}
      />
    </div>
  );
}

export function ApprovalRequestPage() {
  const { ws = "", request = "" } = useParams();
  const shell = useShellData();
  const allowed = useCan(ws, "posts.view");
  const load = useLoad(requestAnswer, `/api/v1/workspaces/${ws}/approval-requests/${request}`);
  const mine = "error" in shell ? undefined : shell.workspaces.find((one) => one.id === ws);
  if (isUnknownWorkspace(shell, ws) || mine?.organization_type === "personal") return <NotFoundPage />;
  if (!allowed) return <ForbiddenPage />;
  const { state } = load;
  if (state.status === "failed") {
    if (state.error.state === "forbidden") return <ForbiddenPage />;
    if (state.error.state === "not_found") return <NotFoundPage />;
    return (
      <ErrorPanel
        focusOnMount
        error={state.error}
        what={<Trans id="approval.request.load.what">We could not load this request</Trans>}
        onRetry={load.reload}
      />
    );
  }
  if (state.status === "loading") {
    return (
      <LoadingStatus
        shape="detail"
        label={<Trans id="approval.request.loading">Loading the request</Trans>}
        retry={load.reload}
        reserve="min-h-24"
      />
    );
  }
  return <Request ws={ws} view={state.data} onChanged={load.refresh} />;
}
