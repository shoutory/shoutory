import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { request } from "../../http/client";
import { Button } from "../../ui/button";
import { DirText } from "../../ui/dir-text";
import { ErrorPanel } from "../../ui/error-panel";
import { TextField } from "../../ui/text-field";
import { toasts } from "../../ui/toast";
import { type Detail, detailSchema } from "./media";
import { type EditHandlers, useSend } from "./media-edit";

const ALT_MAX = 2000;

function AltForm({ medium, base, handlers }: { medium: Detail; base: string; handlers: EditHandlers }) {
  const { t } = useLingui();
  const [text, setText] = useState(medium.alt_text ?? "");
  const save = useSend({
    send: (alt: string | null) => request(detailSchema, base, { method: "PATCH", body: { alt_text: alt } }),
    done: (fresh) => {
      handlers.onSaved(fresh);
      toasts.show({ kind: "success", title: t({ id: "media.edit.saved", message: "Changes saved" }) });
    },
    settle: (error) => {
      if (error.status === 404) handlers.onGone();
      return error.status === 404;
    },
    lost: t({ id: "media.alt.failed.what", message: "We could not save the alt text" }),
  });
  return (
    <form
      className="flex max-w-md flex-col items-start gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        save.run(text === "" ? null : text);
      }}
    >
      <div className="w-full">
        <TextField
          testId="media-default-alt"
          label={t({ id: "media.alt.label", message: "Default alt text" })}
          value={text}
          maxLength={ALT_MAX}
          onChange={setText}
        />
      </div>
      <p className="text-sm text-text-muted">
        <Trans id="media.alt.note">
          A description for people who cannot see the picture. It is copied to every post you add this picture
          to, where you can change it.
        </Trans>
      </p>
      <Button data-testid="media-default-alt-save" type="submit" busy={save.busy}>
        <Trans id="media.alt.save">Save alt text</Trans>
      </Button>
      {save.failure ? (
        <ErrorPanel
          focusOnMount
          error={save.failure}
          what={<Trans id="media.alt.failed.what">We could not save the alt text</Trans>}
          meaning={<Trans id="media.failed.meaning">Nothing was changed. Try again.</Trans>}
        />
      ) : null}
    </form>
  );
}

/** The text a new post starts with for this picture: a field for one who may edit, the text alone for others. */
export function DefaultAlt(props: { medium: Detail; base: string; handlers: EditHandlers }) {
  const { medium } = props;
  if (medium.actions.includes("edit") && medium.state !== "rejected") return <AltForm {...props} />;
  if (medium.alt_text === null) return null;
  return (
    <p data-testid="media-default-alt" className="flex flex-wrap gap-x-2 wrap-anywhere">
      <span className="font-medium">
        <Trans id="media.alt.label">Default alt text</Trans>
      </span>
      <DirText>{medium.alt_text}</DirText>
    </p>
  );
}
