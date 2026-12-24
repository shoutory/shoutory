import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useRef, useState } from "react";
import { Button } from "./button";
import { mailHref, SHARE_TARGETS } from "./share-targets";
import { TextField } from "./text-field";

const AWAY =
  "inline-flex min-h-10 pointer-coarse:min-h-11 items-center text-link underline outline-offset-2 " +
  "focus-visible:outline-2 focus-visible:outline-focus";

function Away({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a
      className={AWAY}
      href={href}
      rel="noopener noreferrer"
      {...(href.startsWith("https:") ? { target: "_blank" } : {})}
    >
      {children}
    </a>
  );
}

// A browser offers the clipboard and the share sheet only over HTTPS or on this computer, and not every one has a sheet.
function CopyAndShare({ link, message }: { link: string; message: string }) {
  const [copy, setCopy] = useState<"idle" | "done" | "failed">("idle");
  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(link);
      setCopy("done");
    } catch (error) {
      // A browser may refuse the clipboard; the field keeps the link.
      if (!(error instanceof DOMException)) throw error;
      setCopy("failed");
    }
  };
  const share = async () => {
    try {
      await navigator.share({ text: message, url: link });
    } catch (error) {
      // Closing the sheet, or a sheet the browser will not open, leaves the other ways on the screen.
      if (!(error instanceof DOMException)) throw error;
    }
  };
  return (
    <>
      {navigator.clipboard ? (
        <Button onPress={() => void copyLink()}>
          <Trans id="client_links.copy">Copy link</Trans>
        </Button>
      ) : null}
      {"share" in navigator ? (
        <Button onPress={() => void share()}>
          <Trans id="send_link.share">Share</Trans>
        </Button>
      ) : null}
      <span role="status" className="text-sm text-text-muted">
        {copy === "done" ? <Trans id="client_links.copied">Copied.</Trans> : null}
        {copy === "failed" ? (
          <Trans id="client_links.copy_failed">Could not copy. Select the link and copy it.</Trans>
        ) : null}
      </span>
    </>
  );
}

/** A link that is shown once: in a field to take by hand, with the ways to send it on. It takes the focus. */
export function SendLink({ link, message, testId }: { link: string; message: string; testId?: string }) {
  const { t } = useLingui();
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => field.current?.focus(), []);
  return (
    <div className="flex flex-col gap-3">
      <TextField
        label={t({ id: "send_link.field", message: "Link" })}
        value={link}
        isReadOnly
        ltr
        inputRef={field}
        {...(testId ? { testId } : {})}
      />
      <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
        <CopyAndShare link={link} message={message} />
        {SHARE_TARGETS.map(({ name, href }) => (
          <Away key={name} href={href(message, link)}>
            <Trans id="send_link.through">Send with {name}</Trans>
          </Away>
        ))}
        <Away href={mailHref(message, link)}>
          <Trans id="send_link.mail">Send by email</Trans>
        </Away>
      </div>
    </div>
  );
}
