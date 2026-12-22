import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useState } from "react";
import { Form } from "react-aria-components";
import { SubmitButton } from "../../../auth/auth-frame";
import { useStepUp } from "../../../auth/step-up";
import { request } from "../../../http/client";
import { useChange, useSubmissionKey } from "../../../settings/member-actions";
import { Button } from "../../../ui/button";
import { Dialog } from "../../../ui/dialog";
import { ErrorPanel } from "../../../ui/error-panel";
import { TextField } from "../../../ui/text-field";
import { EventPicker } from "./event-picker";
import {
  type Endpoint,
  endpointPath,
  endpointsPath,
  ifMatch,
  type Saved,
  savedSchema,
} from "./webhooks-data";
import { writeCopy } from "./write-copy";

const MAX_ADDRESS = 2048;

interface Props {
  workspace: string;
  /** The endpoint being changed; absent, a new one is added. */
  endpoint?: Endpoint;
  onClose: () => void;
  onSaved: (saved: Saved) => void;
}

// A change asks for the new address only when one is wanted: the list shows an address without its query, so
// sending it back would read as another address.
function useSave({ workspace, endpoint, onSaved }: Props, url: string, events: string[]) {
  const stepUp = useStepUp();
  const submission = useSubmissionKey();
  return useChange(async () => {
    const address = url.trim();
    const body = { ...(address === "" ? {} : { url: address }), event_types: events };
    const saved = await stepUp(() =>
      request(savedSchema, endpoint ? endpointPath(workspace, endpoint.id) : endpointsPath(workspace), {
        method: endpoint ? "PATCH" : "POST",
        body,
        idempotencyKey: submission.keyFor(body),
        ...(endpoint ? { headers: ifMatch(endpoint.version) } : {}),
      }),
    );
    submission.done();
    onSaved(saved);
  });
}

function AddressField({
  changing,
  value,
  onChange,
}: {
  changing: boolean;
  value: string;
  onChange: (value: string) => void;
}) {
  const { t } = useLingui();
  return (
    <>
      <TextField
        label={
          changing
            ? t({ id: "webhooks.form.new_url", message: "New address (leave empty to keep it)" })
            : t({ id: "webhooks.form.url", message: "Address (https)" })
        }
        testId="webhook-url"
        type="url"
        maxLength={MAX_ADDRESS}
        value={value}
        onChange={onChange}
      />
      {changing && value.trim() !== "" ? (
        <p className="text-sm text-text-muted" data-testid="webhook-url-change">
          <Trans id="webhooks.form.url_change">
            A new address gets a new secret, shown once. The old secret stops working at once, with no
            overlap.
          </Trans>{" "}
          <Trans id="webhooks.form.url_waiting">Retries that are waiting go to the new address.</Trans>
        </p>
      ) : null}
    </>
  );
}

function EndpointForm(props: Props & { onPending: (pending: boolean) => void }) {
  const { workspace, endpoint, onClose, onPending } = props;
  const [url, setUrl] = useState("");
  const [events, setEvents] = useState<string[]>(endpoint?.event_types ?? []);
  const [invalid, setInvalid] = useState(false);
  const missing = (!endpoint && url.trim() === "") || events.length === 0;
  const save = useSave(props, url, events);
  const { pending } = save;
  useEffect(() => onPending(pending), [pending, onPending]);
  return (
    <Form
      validationBehavior="aria"
      className="flex flex-col gap-5"
      onSubmit={(event) => {
        event.preventDefault();
        setInvalid(missing);
        if (!missing) void save.run();
      }}
    >
      <AddressField changing={endpoint !== undefined} value={url} onChange={setUrl} />
      <EventPicker workspace={workspace} value={events} onChange={setEvents} />
      {invalid ? (
        <p role="alert" className="text-sm text-danger" data-testid="webhook-invalid">
          {endpoint ? (
            <Trans id="webhooks.form.no_events">Choose at least one event.</Trans>
          ) : (
            <Trans id="webhooks.form.incomplete">Enter an address and choose at least one event.</Trans>
          )}
        </p>
      ) : null}
      {save.failure ? (
        <ErrorPanel
          focusOnMount
          error={save.failure}
          {...writeCopy(save.failure, { newSecret: endpoint === undefined || url.trim() !== "" })}
        />
      ) : null}
      <div className="flex flex-wrap justify-end gap-3">
        <Button aria-disabled={save.pending} onPress={onClose} data-testid="webhook-cancel">
          <Trans id="webhooks.form.cancel">Cancel</Trans>
        </Button>
        <SubmitButton testId="webhook-save" pending={save.pending} online={save.online}>
          {endpoint ? (
            <Trans id="webhooks.form.save">Save endpoint</Trans>
          ) : (
            <Trans id="webhooks.form.add">Add endpoint</Trans>
          )}
        </SubmitButton>
      </div>
    </Form>
  );
}

export function EndpointDialog(props: Props) {
  const [pending, setPending] = useState(false);
  return (
    <Dialog
      isOpen
      locked={pending}
      onOpenChange={(open) => !open && props.onClose()}
      title={
        props.endpoint ? (
          <Trans id="webhooks.form.edit_title">Edit the endpoint</Trans>
        ) : (
          <Trans id="webhooks.form.add_title">Add an endpoint</Trans>
        )
      }
    >
      <EndpointForm {...props} onPending={setPending} />
    </Dialog>
  );
}
