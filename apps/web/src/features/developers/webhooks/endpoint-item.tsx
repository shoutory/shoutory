import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { Link } from "react-router";
import { readZone } from "../../../account/prefs";
import { request } from "../../../http/client";
import { useChange, useSubmissionKey } from "../../../settings/member-actions";
import { useNeedsServer } from "../../../shell/offline-banner";
import { Banner } from "../../../ui/banner";
import { Button } from "../../../ui/button";
import { DirText, SrName } from "../../../ui/dir-text";
import { ErrorPanel } from "../../../ui/error-panel";
import { LocalizedDateTime, LocalizedNumber } from "../../../ui/localized";
import { classWords } from "./class-words";
import { TestOutcome } from "./test-outcome";
import {
  type Endpoint,
  endpointPath,
  ifMatch,
  type Outcome,
  outcomeSchema,
  savedSchema,
} from "./webhooks-data";
import { writeCopy } from "./write-copy";

interface Props {
  workspace: string;
  endpoint: Endpoint;
  onChanged: () => void;
  onEdit: () => void;
  onRotate: () => void;
  onDelete: () => void;
}

function useTest(workspace: string, id: string) {
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const action = useChange(async () => {
    setOutcome(null);
    const answer = await request(outcomeSchema, `${endpointPath(workspace, id)}/test`, {
      method: "POST",
      body: {},
    });
    setOutcome(answer.outcome);
  });
  return { outcome, ...action };
}

function useReenable({ workspace, endpoint, onChanged }: Props) {
  const submission = useSubmissionKey();
  return useChange(async () => {
    await request(savedSchema, endpointPath(workspace, endpoint.id), {
      method: "PATCH",
      body: { enabled: true },
      headers: ifMatch(endpoint.version),
      idempotencyKey: submission.keyFor(endpoint.version),
    });
    submission.done();
    onChanged();
  });
}

function TestFailure({ failure }: { failure: ReturnType<typeof useTest>["failure"] }) {
  if (!failure) return null;
  if (failure.code === "too_many_requests") {
    return (
      <ErrorPanel
        focusOnMount
        error={failure}
        what={<Trans id="webhooks.test.limit.what">Too many test events</Trans>}
        meaning={
          <Trans id="webhooks.test.limit.meaning">
            Nothing was sent. Wait a few minutes, then send it again.
          </Trans>
        }
      />
    );
  }
  if (failure.state === "maintenance") {
    return (
      <ErrorPanel
        focusOnMount
        error={failure}
        what={<Trans id="webhooks.test.unknown.what">We could not confirm the test</Trans>}
        meaning={
          <Trans id="webhooks.test.unknown.meaning">
            It may or may not have been sent. Check your receiver before you send it again.
          </Trans>
        }
      />
    );
  }
  return <ErrorPanel focusOnMount error={failure} {...writeCopy(failure)} />;
}

function Status({ endpoint }: { endpoint: Endpoint }) {
  const failures = endpoint.consecutive_failures;
  return (
    <span className="text-sm text-text-muted" data-testid="webhook-status">
      {endpoint.status === "active" ? (
        <Trans id="webhooks.status.active">Active</Trans>
      ) : (
        <Trans id="webhooks.status.off">Off</Trans>
      )}
      {failures > 0 ? (
        <>
          {" · "}
          <Trans id="webhooks.status.failures">Failures in a row:</Trans> <LocalizedNumber value={failures} />
        </>
      ) : null}
    </span>
  );
}

// Shown for an endpoint that is off, so the person sees what the receiver last did before turning it on again.
function LastResponse({ last }: { last: NonNullable<Endpoint["last_response"]> }) {
  const { i18n } = useLingui();
  return (
    <span className="text-sm text-text-muted" data-testid="webhook-last-response">
      <Trans id="webhooks.row.last_response">Last response:</Trans> {i18n._(classWords(last.class))}
      {last.status === null ? null : (
        <>
          {" "}
          <DirText dir="ltr">{last.status}</DirText>
        </>
      )}
      {" · "}
      <LocalizedDateTime value={new Date(last.at)} timeZone={readZone()} />
    </span>
  );
}

function Details({ endpoint }: { endpoint: Endpoint }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <code dir="ltr" data-testid="webhook-address" className="max-w-full self-start break-all font-medium">
        {endpoint.url}
      </code>
      <Status endpoint={endpoint} />
      {endpoint.status === "active" || endpoint.last_response === null ? null : (
        <LastResponse last={endpoint.last_response} />
      )}
      <span className="text-sm text-text-muted" data-testid="webhook-event-list">
        <DirText dir="ltr">{endpoint.event_types.join(", ")}</DirText>
      </span>
      {endpoint.overlap_until ? (
        <span className="text-sm text-text-muted" data-testid="webhook-overlap">
          <Trans id="webhooks.overlap">The old secret also works until</Trans>{" "}
          <LocalizedDateTime value={new Date(endpoint.overlap_until)} timeZone={readZone()} />
        </span>
      ) : null}
    </div>
  );
}

function Actions(props: Props & { test: ReturnType<typeof useTest> }) {
  const { workspace, endpoint, test, onEdit, onRotate, onDelete } = props;
  const needsServer = useNeedsServer();
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Link
        to={`/w/${workspace}/settings/webhooks/${encodeURIComponent(endpoint.id)}`}
        data-testid="webhook-log"
        className="inline-flex min-h-6 items-center pointer-coarse:min-h-11 text-link underline"
      >
        <Trans id="webhooks.row.log">Delivery log</Trans>
        <SrName>{endpoint.url}</SrName>
      </Link>
      <Button
        {...needsServer}
        busy={test.pending}
        {...(test.pending ? { "aria-disabled": true } : {})}
        data-testid="webhook-test"
        onPress={() => void test.run()}
      >
        <Trans id="webhooks.row.test">Send test event</Trans>
        <SrName>{endpoint.url}</SrName>
      </Button>
      <Button {...needsServer} data-testid="webhook-rotate" onPress={onRotate}>
        <Trans id="webhooks.row.rotate">Rotate secret</Trans>
        <SrName>{endpoint.url}</SrName>
      </Button>
      <Button {...needsServer} data-testid="webhook-edit" onPress={onEdit}>
        <Trans id="webhooks.row.edit">Edit</Trans>
        <SrName>{endpoint.url}</SrName>
      </Button>
      <Button {...needsServer} data-testid="webhook-delete" onPress={onDelete}>
        <Trans id="webhooks.row.delete">Delete</Trans>
        <SrName>{endpoint.url}</SrName>
      </Button>
    </div>
  );
}

// A block of lines, never a table, so a phone shows the same lines stacked and nothing scrolls sideways.
export function EndpointItem(props: Props) {
  const { t } = useLingui();
  const { workspace, endpoint } = props;
  const test = useTest(workspace, endpoint.id);
  const reenable = useReenable(props);
  const needsServer = useNeedsServer();
  return (
    <li data-testid="webhook-row" className="flex flex-col gap-3 border-b border-border py-4">
      {endpoint.status === "disabled_failures" ? (
        <Banner tone="attention">
          <p data-testid="webhook-disabled">
            {t({
              id: "webhooks.disabled.failures",
              message: "Disabled: too many failures. No events are sent.",
            })}
          </p>
        </Banner>
      ) : null}
      <Details endpoint={endpoint} />
      {endpoint.status === "active" ? null : (
        <Button
          className="self-start"
          busy={reenable.pending}
          {...needsServer}
          {...(reenable.pending ? { "aria-disabled": true } : {})}
          data-testid="webhook-reenable"
          onPress={() => void reenable.run()}
        >
          <Trans id="webhooks.row.reenable">Turn on again</Trans>
          <SrName>{endpoint.url}</SrName>
        </Button>
      )}
      {reenable.failure ? <ErrorPanel error={reenable.failure} {...writeCopy(reenable.failure)} /> : null}
      <Actions {...props} test={test} />
      <div role="status">{test.outcome ? <TestOutcome outcome={test.outcome} /> : null}</div>
      <TestFailure failure={test.failure} />
    </li>
  );
}
