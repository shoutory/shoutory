import { Trans, useLingui } from "@lingui/react/macro";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { DropZone, FileTrigger } from "react-aria-components";
import { useParams } from "react-router";
import type { z } from "zod";
import { readZone } from "../../../account/prefs";
import { useLoad } from "../../../account/use-load";
import { AuthFrame } from "../../../auth/auth-frame";
import { ApiError } from "../../../http/client";
import { useNeedsServer } from "../../../shell/offline-banner";
import { Button } from "../../../ui/button";
import { DirText } from "../../../ui/dir-text";
import { ErrorPanel } from "../../../ui/error-panel";
import { LoadingStatus } from "../../../ui/loading-status";
import { LocalizedDateTime, LocalizedNumber } from "../../../ui/localized";
import { linkSchema, readLink, refusedHere, sendFile, type UploadLink } from "./upload-data";

const TITLE = <Trans id="upload.title">Upload a file</Trans>;

// What ends the page's use: the link cannot be used any more, whatever the person does next.
const ENDED = {
  done: <Trans id="upload.done">The file is uploaded. You can go back to the app that asked for it.</Trans>,
  used: (
    <Trans id="upload.used">
      This link was used already. Ask the app to check whether the file arrived before you send it again.
    </Trans>
  ),
  expired: <Trans id="upload.expired">This link has expired. Ask for a new one.</Trans>,
  unknown: (
    <Trans id="upload.unknown">
      This link does not work. Sign in as the person whose app or key made it, or ask for a new one.
    </Trans>
  ),
  "refused-size": (
    <Trans id="upload.refused_size">
      The server found the file too large. The link is used up, so ask for a new one.
    </Trans>
  ),
  "refused-type": (
    <Trans id="upload.refused_type">
      The server found another type of file than the link takes. The link is used up, so ask for a new one.
    </Trans>
  ),
} satisfies Record<string, ReactNode>;
type Ended = keyof typeof ENDED;

const AFTER_REFUSAL: Record<string, Ended> = {
  payload_too_large: "refused-size",
  unsupported_media_type: "refused-type",
  not_found: "unknown",
};

const WRONG = {
  too_large: (
    <Trans id="upload.too_large">This file is larger than the link takes. Choose another one.</Trans>
  ),
  wrong_type: (
    <Trans id="upload.wrong_type">This file is not the type the link takes. Choose another one.</Trans>
  ),
  other_size: (
    <Trans id="upload.other_size">
      This file is not the size the link was made for. Choose that same file, or ask for a new link.
    </Trans>
  ),
};

// The message replaces the whole page body, so focus goes to it: a region mounted with its text is not announced.
function End({ kind }: { kind: Ended }) {
  const message = useRef<HTMLParagraphElement>(null);
  useEffect(() => message.current?.focus(), []);
  return (
    <p ref={message} tabIndex={-1} data-testid={`upload-${kind}`}>
      {ENDED[kind]}
    </p>
  );
}

function Facts({ link }: { link: UploadLink }) {
  return (
    <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1">
      <dt className="text-text-muted">
        <Trans id="upload.name">File</Trans>
      </dt>
      <dd data-testid="upload-name" className="min-w-0 wrap-anywhere">
        <DirText>{link.file_name}</DirText>
      </dd>
      {link.content_type === null ? null : (
        <>
          <dt className="text-text-muted">
            <Trans id="upload.type">Type</Trans>
          </dt>
          <dd>
            <DirText dir="ltr">{link.content_type}</DirText>
          </dd>
        </>
      )}
      {link.size_bytes === null ? null : (
        <>
          <dt className="text-text-muted">
            <Trans id="upload.size">At most</Trans>
          </dt>
          <dd>
            <Trans id="upload.kilobytes">
              <LocalizedNumber value={Math.ceil(link.size_bytes / 1024)} /> KB
            </Trans>
          </dd>
        </>
      )}
      <dt className="text-text-muted">
        <Trans id="upload.until">Works until</Trans>
      </dt>
      <dd>
        <LocalizedDateTime value={new Date(link.expires_at)} timeZone={readZone()} />
      </dd>
    </dl>
  );
}

function Picker({ link, busy, onPick }: { link: UploadLink; busy: boolean; onPick: (file: File) => void }) {
  const needsServer = useNeedsServer();
  return (
    <DropZone
      onDrop={async (event) => {
        const dropped = event.items.find((item) => item.kind === "file");
        if (dropped?.kind === "file") onPick(await dropped.getFile());
      }}
      className="flex flex-col items-center gap-3 rounded-md border-2 border-dashed border-border-control p-6 data-[drop-target]:bg-highlight"
    >
      <p>
        <Trans id="upload.drop">Drop the file here, or choose it.</Trans>
      </p>
      <FileTrigger
        {...(link.content_type === null ? {} : { acceptedFileTypes: [link.content_type] })}
        onSelect={(picked) => {
          const file = picked?.[0];
          if (file) onPick(file);
        }}
      >
        <Button rank="primary" {...needsServer} busy={busy} data-testid="upload-pick">
          <Trans id="upload.pick">Choose a file</Trans>
        </Button>
      </FileTrigger>
    </DropZone>
  );
}

type Sending =
  | { at: "choosing"; wrong?: keyof typeof WRONG }
  | { at: "sending" }
  | { at: "ended"; kind: Ended }
  | { at: "failed"; error: ApiError };

function useSending(token: string, link: UploadLink) {
  const [state, setState] = useState<Sending>({ at: "choosing" });
  const pick = async (file: File) => {
    if (state.at === "sending") return;
    const wrong = refusedHere(link, file);
    if (wrong) return setState({ at: "choosing", wrong });
    setState({ at: "sending" });
    try {
      await sendFile(token, file);
      setState({ at: "ended", kind: "done" });
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      const kind = AFTER_REFUSAL[error.code];
      setState(kind ? { at: "ended", kind } : { at: "failed", error });
    }
  };
  return { state, pick };
}

function Ready({ token, link, reload }: { token: string; link: UploadLink; reload: () => void }) {
  const { state, pick } = useSending(token, link);
  const { t } = useLingui();
  if (state.at === "ended") return <End kind={state.kind} />;
  return (
    <>
      <Facts link={link} />
      {state.at === "failed" ? (
        <ErrorPanel
          focusOnMount
          error={state.error}
          what={<Trans id="upload.failed.what">We could not confirm the upload</Trans>}
          meaning={
            <Trans id="upload.failed.meaning">
              The file may or may not have arrived. Ask the app to check before you send it again.
            </Trans>
          }
        />
      ) : (
        <Picker link={link} busy={state.at === "sending"} onPick={(file) => void pick(file)} />
      )}
      {state.at === "failed" ? (
        <Button className="self-start" onPress={reload}>
          <Trans id="upload.reload">Check the link again</Trans>
        </Button>
      ) : null}
      {state.at === "sending" ? (
        // No value: a send by fetch reports no share sent.
        <progress aria-label={t({ id: "upload.sending", message: "Uploading…" })} className="w-full" />
      ) : null}
      <p role="status" className="min-h-6">
        {state.at === "sending" ? <Trans id="upload.sending">Uploading…</Trans> : null}
      </p>
      {state.at === "choosing" && state.wrong ? (
        <p role="alert" data-testid={`upload-${state.wrong.replace("_", "-")}`}>
          {WRONG[state.wrong]}
        </p>
      ) : null}
    </>
  );
}

function Opened({ token }: { token: string }) {
  const read = useCallback((_schema: z.ZodType<UploadLink>) => readLink(token), [token]);
  const { state, reload } = useLoad(linkSchema, "/api/me/upload-link", 0, read);
  if (state.status === "loading")
    return <LoadingStatus shape="form" label={<Trans id="system.loading">Loading</Trans>} retry={reload} />;
  if (state.status === "failed") {
    if (state.error.state === "not_found") return <End kind="unknown" />;
    return (
      <ErrorPanel
        focusOnMount
        error={state.error}
        what={<Trans id="upload.read_failed.what">We could not open this link</Trans>}
        meaning={<Trans id="upload.read_failed.meaning">Nothing was used up. Try again.</Trans>}
        onRetry={reload}
      />
    );
  }
  if (state.data.state !== "ready") return <End kind={state.data.state} />;
  return <Ready token={token} link={state.data} reload={reload} />;
}

export function UploadPage() {
  const { token = "" } = useParams();
  return (
    <AuthFrame title={TITLE}>
      <Opened key={token} token={token} />
    </AuthFrame>
  );
}
