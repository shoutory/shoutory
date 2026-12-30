import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { type FormEvent, useState } from "react";
import { Form } from "react-aria-components";
import { z } from "zod";
import { useStepUp } from "../../../auth/step-up";
import { type ApiError, outcomeUnknown, request } from "../../../http/client";
import { formatNumber } from "../../../i18n/i18n";
import { useOnline } from "../../../shell/offline-banner";
import type { Workspace } from "../../../shell/shell-data";
import { Button } from "../../../ui/button";
import { ConfirmChange, changeCopy, useChange, useHeadingFocus } from "../../../ui/change-actions";
import { Dialog } from "../../../ui/dialog";
import { DirText } from "../../../ui/dir-text";
import { ErrorPanel } from "../../../ui/error-panel";
import { useFormatPrefs } from "../../../ui/localized";
import { TextField } from "../../../ui/text-field";
import { UNCONFIRMED } from "../../../ui/unconfirmed";
import { createdSchema, type ServerRow } from "./keys-data";
import { useOfflineLine, useOfflineWords } from "./offline-line";
import { useReadAfterFailure } from "./use-read-after-failure";

const refusedAddress = (error: ApiError | null) => error?.details?.reason === "address_not_allowed";

function addCopy(error: ApiError) {
  if (outcomeUnknown(error)) return UNCONFIRMED;
  if (error.code === "limit_reached") {
    return {
      what: <Trans id="ai.keys.server_limit.what">The limit is 20 servers</Trans>,
      meaning: <Trans id="ai.keys.server_limit.meaning">Remove one to add another.</Trans>,
    };
  }
  if (error.code === "conflict") {
    return {
      what: <Trans id="ai.keys.server_added.what">This server is already added</Trans>,
      meaning: <Trans id="ai.keys.server_added.meaning">Use the one in the list.</Trans>,
    };
  }
  return changeCopy(error);
}

interface AddProps {
  path: string;
  onClose: () => void;
  onAdded: () => void;
  onFailure: () => void;
}

const wholeAddress = (value: string) => /^https?:\/\//i.test(value) && URL.canParse(value);

function useAddServer({ path, onClose, onAdded, onFailure }: AddProps) {
  const stepUp = useStepUp();
  const [address, setAddress] = useState("");
  // What was last judged: a refusal is about that value and no other.
  const [judged, setJudged] = useState("");
  const add = useChange(async () => {
    const body = { base_url: address.trim() };
    await stepUp(() => request(createdSchema, path, { method: "POST", body }));
    onAdded();
    onClose();
  }, onFailure);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const value = address.trim();
    if (value === "" || add.pending || !add.online) return;
    setJudged(value);
    if (wholeAddress(value)) void add.run();
  };
  const same = judged !== "" && address.trim() === judged;
  const incomplete = same && !wholeAddress(judged);
  const refused = same && !incomplete && refusedAddress(add.failure);
  return { address, setAddress, add, submit, incomplete, refused };
}

function useAddressError(incomplete: boolean, refused: boolean): string | undefined {
  const { t } = useLingui();
  if (incomplete) {
    return t({
      id: "ai.keys.whole_address",
      message: "Enter the whole address, starting with https:// or http://.",
    });
  }
  return refused ? t({ id: "ai.keys.blocked_address", message: "This address is not allowed." }) : undefined;
}

function AddServer(props: AddProps) {
  const { onClose } = props;
  const { t } = useLingui();
  const online = useOnline();
  const { address, setAddress, add, submit, incomplete, refused } = useAddServer(props);
  const error = useAddressError(incomplete, refused);
  const offline = useOfflineWords();
  return (
    <Dialog
      title={<Trans id="ai.keys.add_server">Add server</Trans>}
      isOpen
      locked={add.pending}
      onOpenChange={(open) => !open && onClose()}
    >
      <Form onSubmit={submit} validationBehavior="aria" className="flex flex-col gap-4">
        <TextField
          label={t({ id: "ai.keys.server_address", message: "Server base address" })}
          testId="ai-server-url"
          type="url"
          isRequired
          value={address}
          onChange={setAddress}
          description={t({
            id: "ai.keys.server_help",
            message: "An address on your own network works only if the person who runs Shoutory allowed it.",
          })}
          {...(error === undefined ? {} : { errorMessage: error })}
        />
        {add.failure && !refusedAddress(add.failure) ? (
          <ErrorPanel focusOnMount error={add.failure} {...addCopy(add.failure)} />
        ) : null}
        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="submit"
            data-testid="ai-server-save"
            busy={add.pending}
            aria-disabled={add.pending || !online || address.trim() === ""}
            {...(online ? {} : { reason: offline })}
          >
            <Trans id="ai.keys.add_server">Add server</Trans>
          </Button>
          <Button aria-disabled={add.pending} onPress={onClose}>
            <Trans id="members.dismiss">Not now</Trans>
          </Button>
        </div>
      </Form>
    </Dialog>
  );
}

// What removing the server stops, by name, the workspaces' own keys included.
function Impact({ server, workspaces }: { server: ServerRow; workspaces: readonly Workspace[] }) {
  const { t } = useLingui();
  const count = server.keys.length;
  const shown = formatNumber(count, useFormatPrefs());
  const ownerOf = (id: string | null) =>
    id === null ? (
      <Trans id="ai.keys.organization_key">organization key</Trans>
    ) : (
      <DirText>{workspaces.find((one) => one.id === id)?.name ?? ""}</DirText>
    );
  return (
    <>
      <p>
        {t({
          id: "ai.keys.remove_impact",
          message: plural(count, {
            0: "No key uses this server.",
            one: `${shown} key uses this server and will be revoked. You cannot undo this.`,
            other: `${shown} keys use this server and will be revoked. You cannot undo this.`,
          }),
        })}
      </p>
      {count > 0 ? (
        <ul className="mt-3 flex flex-col gap-1 break-words">
          {server.keys.map((key) => (
            <li key={key.id}>
              <DirText>{key.label}</DirText>: {ownerOf(key.workspace_id)}
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

function RemoveServer({
  path,
  server,
  workspaces,
  onClose,
  onRemoved,
  onFailure,
}: {
  path: string;
  server: ServerRow;
  workspaces: readonly Workspace[];
  onClose: () => void;
  onRemoved: () => void;
  onFailure: () => void;
}) {
  const stepUp = useStepUp();
  const offlineReason = useOfflineWords();
  return (
    <ConfirmChange
      offlineReason={offlineReason}
      title={<Trans id="ai.keys.remove_server">Remove server</Trans>}
      label={<Trans id="ai.keys.remove_server">Remove server</Trans>}
      dismiss={<Trans id="ai.keys.keep_server">Keep server</Trans>}
      form
      isOpen
      onClose={onClose}
      onFailure={onFailure}
      copyFor={(error) => (outcomeUnknown(error) ? UNCONFIRMED : undefined)}
      run={async () => {
        const at = `${path}/${server.id}`;
        await stepUp(() => request(z.unknown(), at, { method: "DELETE" }));
      }}
      onDone={onRemoved}
    >
      <Impact server={server} workspaces={workspaces} />
    </ConfirmChange>
  );
}

interface Props {
  path: string;
  servers: readonly ServerRow[];
  canAdd: boolean;
  workspaces: readonly Workspace[];
  refresh: () => void;
}

type Open = { mode: "add" } | { mode: "remove"; server: ServerRow } | null;

function ServerList({ servers, onRemove }: { servers: Props["servers"]; onRemove: (s: ServerRow) => void }) {
  const { online, describes, line } = useOfflineLine();
  if (servers.length === 0)
    return (
      <p className="text-text-muted">
        <Trans id="ai.keys.no_servers">No servers yet.</Trans>
      </p>
    );
  return (
    <ul className="flex flex-col gap-3">
      {line === null ? null : <li>{line}</li>}
      {servers.map((server) => (
        <li key={server.id} data-testid="ai-server-row" className="flex flex-wrap items-center gap-3">
          <span className="min-w-0 break-all">
            <DirText dir="ltr">{server.base_url}</DirText>
          </span>
          <Button
            data-testid="ai-server-remove"
            aria-disabled={!online}
            {...describes}
            onPress={() => onRemove(server)}
          >
            <Trans id="ai.keys.remove_server">Remove server</Trans>
            <span className="sr-only">
              {" "}
              <DirText dir="ltr">{server.base_url}</DirText>
            </span>
          </Button>
        </li>
      ))}
    </ul>
  );
}

type DialogProps = Omit<Props, "canAdd"> & { open: Open; onClose: () => void; onRemoved: () => void };

function ServerDialogs({ path, servers, workspaces, refresh, open, onClose, onRemoved }: DialogProps) {
  const after = useReadAfterFailure(refresh);
  const close = () => {
    onClose();
    after.closed();
  };
  if (open?.mode === "add")
    return <AddServer path={path} onClose={close} onAdded={refresh} onFailure={after.failed} />;
  if (open?.mode !== "remove") return null;
  // As the latest read has it: it was asked for when this dialog opened.
  const server = servers.find((one) => one.id === open.server.id) ?? open.server;
  const shown = { path, server, workspaces, onClose: close, onRemoved, onFailure: after.failed };
  return <RemoveServer {...shown} />;
}

/** The organization's model servers. */
export function Servers({ path, servers, canAdd, workspaces, refresh }: Props) {
  const heading = useHeadingFocus();
  const [open, setOpen] = useState<Open>(null);
  const [removed, setRemoved] = useState(false);
  const askToRemove = (server: ServerRow) => {
    setOpen({ mode: "remove", server });
    refresh();
  };
  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 ref={heading.ref} tabIndex={-1} className="font-heading text-xl outline-none">
          <Trans id="ai.keys.servers">Servers</Trans>
        </h2>
        {canAdd ? (
          <Button data-testid="ai-server-add" onPress={() => setOpen({ mode: "add" })}>
            <Trans id="ai.keys.add_server">Add server</Trans>
          </Button>
        ) : null}
      </div>
      <p role="status">
        {removed ? <Trans id="ai.keys.server_removed">Server removed. Its keys are revoked.</Trans> : null}
      </p>
      <ServerList servers={servers} onRemove={askToRemove} />
      <ServerDialogs
        {...{ path, servers, workspaces, refresh, open }}
        onClose={() => setOpen(null)}
        onRemoved={() => {
          setRemoved(true);
          refresh();
          heading.move();
        }}
      />
    </section>
  );
}
