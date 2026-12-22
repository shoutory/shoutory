import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { readZone } from "../../../account/prefs";
import { useNeedsServer } from "../../../shell/offline-banner";
import { Button } from "../../../ui/button";
import { DirText, SrName } from "../../../ui/dir-text";
import { LocalizedDateTime, LocalizedNumber } from "../../../ui/localized";
import { classWords } from "../webhooks/class-words";
import { EVENT_NAMES } from "../webhooks/webhooks-data";
import type { Delivery } from "./log-data";

// Only these say for certain that the receiver got nothing; any other attempt with no answer may have arrived.
const NEVER_SENT = new Set(["dns", "refused", "blocked", "key_unusable"]);

const STATUS = {
  pending: msg({ id: "webhooks.log.waiting", message: "Waiting" }),
  delivered: msg({ id: "webhooks.log.delivered", message: "Delivered" }),
  failed: msg({ id: "webhooks.log.failed", message: "Failed" }),
  cancelled: msg({ id: "webhooks.log.cancelled", message: "Cancelled" }),
  unconfirmed: msg({ id: "webhooks.log.unconfirmed", message: "Not confirmed" }),
} as const;

function statusOf(row: Delivery) {
  const unanswered = row.response_status === null && !NEVER_SENT.has(row.class ?? "");
  return row.status === "failed" && unanswered ? STATUS.unconfirmed : STATUS[row.status];
}

function useEventName(): (type: string) => string {
  const { i18n } = useLingui();
  return (type) => {
    const known = EVENT_NAMES[type as keyof typeof EVENT_NAMES];
    return known === undefined ? type : i18n._(known);
  };
}

function When({ value }: { value: string }) {
  return <LocalizedDateTime value={new Date(value)} timeZone={readZone()} />;
}

function Outcome({ row }: { row: Delivery }) {
  const { i18n } = useLingui();
  const code =
    row.response_status === null ? null : (
      <>
        {" "}
        <DirText dir="ltr">{row.response_status}</DirText>
      </>
    );
  return (
    <>
      <p className="font-medium" data-testid="delivery-status">
        {i18n._(statusOf(row))}
        {row.status === "delivered" ? code : null}
      </p>
      {row.class === null || row.status === "delivered" ? null : (
        <p data-testid="delivery-class">
          {i18n._(classWords(row.class))}
          {code}
        </p>
      )}
    </>
  );
}

function Facts({ row }: { row: Delivery }) {
  return (
    <div className="flex flex-col gap-1 text-sm text-text-muted">
      <p>
        <Trans id="webhooks.log.attempt">Attempt</Trans> <LocalizedNumber value={row.attempt} />
        {" · "}
        <Trans id="webhooks.log.sequence">Event number</Trans> <LocalizedNumber value={row.sequence} />
      </p>
      <p className="flex flex-col">
        <Trans id="webhooks.log.event_id">Event id</Trans>
        <code dir="ltr" data-testid="delivery-event-id" className="max-w-full self-start break-all">
          {row.event_id}
        </code>
      </p>
      {row.attempted_at === null ? null : (
        <p>
          <Trans id="webhooks.log.attempted">Attempted</Trans> <When value={row.attempted_at} />
          {row.duration_ms === null ? null : (
            <>
              {" · "}
              <Trans id="webhooks.log.took">
                Took <LocalizedNumber value={row.duration_ms} /> ms
              </Trans>
            </>
          )}
        </p>
      )}
      {row.next_attempt_at === null ? null : (
        <p data-testid="delivery-next">
          <Trans id="webhooks.log.next">Next try</Trans> <When value={row.next_attempt_at} />
        </p>
      )}
    </div>
  );
}

/** One attempt: what is known about it, what the receiver answered and, when it may be asked, one more try. */
export function DeliveryItem({ row, onSend }: { row: Delivery; onSend?: (() => void) | undefined }) {
  const eventName = useEventName()(row.event_type);
  const needsServer = useNeedsServer();
  return (
    <li
      data-testid="delivery-row"
      data-status={row.status}
      data-event-id={row.event_id}
      data-attempt={row.attempt}
      className="flex flex-col gap-2 border-b border-border py-4"
    >
      <h2 className="font-heading text-lg">
        <DirText>{eventName}</DirText>
      </h2>
      <Outcome row={row} />
      <Facts row={row} />
      {row.excerpt === "" ? null : (
        <div className="flex flex-col gap-1 text-sm">
          <p>
            <Trans id="webhooks.log.answer">The receiver answered:</Trans>
          </p>
          <code
            dir="ltr"
            data-testid="delivery-excerpt"
            className="max-w-full self-start break-all rounded-md bg-surface-muted p-3"
          >
            {row.excerpt}
          </code>
        </div>
      )}
      {onSend === undefined || row.status === "pending" ? null : (
        <Button {...needsServer} className="self-start" data-testid="delivery-redeliver" onPress={onSend}>
          <Trans id="webhooks.log.send_again">Send again</Trans>
          <SrName>
            {eventName} <LocalizedNumber value={row.sequence} />,{" "}
            <Trans id="webhooks.log.attempt">Attempt</Trans> <LocalizedNumber value={row.attempt} />
          </SrName>
        </Button>
      )}
    </li>
  );
}
