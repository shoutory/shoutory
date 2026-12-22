import { Trans } from "@lingui/react/macro";
import { type ReactNode, useEffect, useState } from "react";
import { Link, useParams } from "react-router";
import { z } from "zod";
import { ApiError, request } from "../../../http/client";
import { NotFoundPage } from "../../../pages/system-pages";
import {
  ConfirmChange,
  changeCopy,
  Listed,
  useHeadingFocus,
  useSubmissionKey,
} from "../../../settings/member-actions";
import { Banner } from "../../../ui/banner";
import { Button } from "../../../ui/button";
import { EmptyState } from "../../../ui/empty-state";
import { ErrorPanel } from "../../../ui/error-panel";
import { DeveloperGate } from "../developer-gate";
import { WEBHOOKS_REFUSED } from "../webhooks/write-copy";
import { DeliveryItem } from "./delivery-item";
import { type Delivery, deliveriesPath, useDeliveryLog } from "./log-data";

const SIGNATURE_GUIDE = "https://github.com/shoutory/shoutory/blob/main/docs/developers/webhooks.md";

interface Words {
  what: ReactNode;
  meaning: ReactNode;
}

const nothingQueued = <Trans id="webhooks.log.nothing_queued">Nothing was queued.</Trans>;
const BY_REASON: Record<string, Words> = {
  wrong_state: {
    what: <Trans id="webhooks.log.refused.off">This endpoint is off</Trans>,
    meaning: nothingQueued,
  },
  already_waiting: {
    what: <Trans id="webhooks.log.refused.waiting">This event is already waiting to be sent again</Trans>,
    meaning: nothingQueued,
  },
};

// A lost answer leaves it open whether the event was queued, so the words never say either way.
function sendCopy(error: ApiError): Words {
  const named = BY_REASON[error.details?.reason ?? ""];
  if (named) return named;
  if (error.code === "too_many_requests") {
    return {
      what: <Trans id="webhooks.log.limit.what">Too many sends</Trans>,
      meaning: <Trans id="webhooks.log.limit.meaning">Nothing was queued. Wait a few minutes.</Trans>,
    };
  }
  if (error.state === "not_found") {
    return {
      what: <Trans id="webhooks.log.gone">This delivery is no longer in the log</Trans>,
      meaning: nothingQueued,
    };
  }
  if (error.state === "maintenance") {
    return {
      what: <Trans id="webhooks.log.unknown.what">We could not confirm the request</Trans>,
      meaning: (
        <Trans id="webhooks.log.unknown.meaning">
          It may or may not have been queued. Reload before you try again.
        </Trans>
      ),
    };
  }
  return changeCopy(error);
}

interface DialogProps {
  path: string;
  row: Delivery | null;
  onClose: () => void;
  onQueued: () => void;
  onRefused: () => void;
}

function SendDialog({ path, row, onClose, onQueued, onRefused }: DialogProps) {
  const submission = useSubmissionKey();
  return (
    <ConfirmChange
      title={<Trans id="webhooks.log.confirm.title">Send this event again?</Trans>}
      label={<Trans id="webhooks.log.send_again">Send again</Trans>}
      isOpen={row !== null}
      onClose={onClose}
      copyFor={sendCopy}
      run={async () => {
        await request(z.unknown(), `${path}/${encodeURIComponent(row?.id ?? "")}/redeliver`, {
          method: "POST",
          body: {},
          idempotencyKey: submission.keyFor(row?.id),
        });
        submission.done();
      }}
      onDone={onQueued}
      // A refusal is final, so the next press is a new request; a lost answer is repeated with the same key.
      onFailure={(error) => {
        if (error.state === "maintenance") return;
        submission.done();
        onRefused();
      }}
    >
      <Trans id="webhooks.log.confirm.body">
        One more attempt is added with the same event id. Your receiver may get the event twice.
      </Trans>
    </ConfirmChange>
  );
}

type Log = ReturnType<typeof useDeliveryLog>;
type View = Extract<Log["state"], { status: "done" }>["data"];

function LogList({
  endpoint,
  page,
  more,
  showMore,
  onSend,
}: View & { more: Log["more"]; showMore: Log["showMore"]; onSend: (row: Delivery) => void }) {
  const active = endpoint.status === "active";
  return (
    <>
      <p className="flex flex-col">
        <code
          dir="ltr"
          data-testid="delivery-address"
          className="max-w-full self-start break-all font-medium"
        >
          {endpoint.url}
        </code>
      </p>
      {active ? null : (
        <Banner tone="attention">
          <p data-testid="delivery-off">
            <Trans id="webhooks.log.off">
              This endpoint is off. Nothing is sent while it is off. The log is kept for 30 days.
            </Trans>
          </p>
        </Banner>
      )}
      {page.data.length === 0 ? (
        <EmptyState kind="first-use" title={<Trans id="webhooks.log.empty_title">No deliveries yet</Trans>}>
          <Trans id="webhooks.log.empty_body">Events sent to this address appear here for 30 days.</Trans>
        </EmptyState>
      ) : (
        <ul data-testid="delivery-list">
          {page.data.map((row) => (
            <DeliveryItem key={row.id} row={row} onSend={active ? () => onSend(row) : undefined} />
          ))}
        </ul>
      )}
      {more instanceof ApiError ? (
        <ErrorPanel
          error={more}
          what={<Trans id="webhooks.log.more_failed.what">We could not load more deliveries</Trans>}
          meaning={<Trans id="webhooks.log.more_failed.meaning">The ones above are still here.</Trans>}
          onRetry={() => void showMore()}
        />
      ) : null}
      {page.meta.next_cursor === null ? null : (
        <Button
          className="mt-4"
          data-testid="delivery-more"
          busy={more === "busy"}
          onPress={() => void showMore()}
        >
          <Trans id="webhooks.log.more">Show more</Trans>
        </Button>
      )}
    </>
  );
}

// The closed dialog gives focus back to the button that opened it. A read after a send can take that button away, before
// or after the dialog closes, and the focus would then be left on the page's body.
function useFocusAfterSend(open: boolean, view: View | null, move: () => void) {
  const [sentFrom, setSentFrom] = useState<string | null>(null);
  const gone =
    sentFrom !== null &&
    view !== null &&
    !(view.endpoint.status === "active" && view.page.data.some((row) => row.id === sentFrom));
  useEffect(() => {
    if (open || !gone) return;
    setSentFrom(null);
    // The dialog may still be leaving the page, with the focus inside it.
    const at = document.activeElement;
    if (at === document.body || at?.closest('[role="dialog"]')) move();
  }, [open, gone, move]);
  return setSentFrom;
}

function Attempts({ workspace, endpoint }: { workspace: string; endpoint: string }) {
  const heading = useHeadingFocus();
  const { state, reload, refresh, more, showMore } = useDeliveryLog(workspace, endpoint);
  const [chosen, setChosen] = useState<Delivery | null>(null);
  const view = state.status === "done" ? state.data : null;
  const sendFrom = useFocusAfterSend(chosen !== null, view, heading.move);
  const [queued, setQueued] = useState(false);
  if (state.status === "failed" && state.error.state === "not_found") return <NotFoundPage />;
  return (
    <>
      <Link
        to={`/w/${workspace}/settings/webhooks`}
        className="inline-flex min-h-6 items-center pointer-coarse:min-h-11 text-link underline"
      >
        <Trans id="webhooks.log.back">Back to webhooks</Trans>
      </Link>
      <h1 ref={heading.ref} tabIndex={-1} className="font-heading text-2xl outline-none">
        <Trans id="webhooks.log.title">Delivery log</Trans>
      </h1>
      <p className="mt-2 max-w-prose text-text-muted">
        <Trans id="webhooks.log.intro">Attempts from the last 30 days, newest first.</Trans>
      </p>
      <p>
        <a
          href={SIGNATURE_GUIDE}
          data-testid="signature-guide"
          className="inline-flex min-h-6 items-center pointer-coarse:min-h-11 text-link underline"
        >
          <Trans id="webhooks.log.guide">How to verify the signature</Trans>
        </a>
      </p>
      <p role="status" className="min-h-6">
        {queued ? (
          <span data-testid="delivery-queued">
            <Trans id="webhooks.log.queued">Queued. It is sent shortly.</Trans>
          </span>
        ) : null}
      </p>
      <Listed state={state} reload={reload} shape="cards" reserve="min-h-56">
        {(view) => (
          <LogList
            {...view}
            more={more}
            showMore={showMore}
            onSend={(row) => {
              setQueued(false);
              sendFrom(row.id);
              setChosen(row);
            }}
          />
        )}
      </Listed>
      <SendDialog
        path={deliveriesPath(workspace, endpoint)}
        row={chosen}
        onClose={() => setChosen(null)}
        onQueued={() => {
          setQueued(true);
          refresh();
        }}
        onRefused={refresh}
      />
    </>
  );
}

export function WebhookLogPage() {
  const { id = "" } = useParams();
  return (
    <DeveloperGate title={<Trans id="webhooks.log.title">Delivery log</Trans>} refused={WEBHOOKS_REFUSED}>
      {(workspace) => <Attempts workspace={workspace} endpoint={id} />}
    </DeveloperGate>
  );
}
