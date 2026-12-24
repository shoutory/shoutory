import { Trans, useLingui } from "@lingui/react/macro";
import { useRef, useState } from "react";
import { FileTrigger } from "react-aria-components";
import { useSignIn } from "../features/channels/channels-hub";
import { useMediaFacts, useUploader } from "../features/composer/media-state";
import { Uploads } from "../features/composer/uploads";
import { keepFile } from "../features/media/keep-file";
import { asApiError, hasThumb, type Media } from "../features/media/media";
import { formatNumber } from "../i18n/i18n";
import { useCan } from "../shell/shell-data";
import { Button } from "../ui/button";
import { DirText } from "../ui/dir-text";
import { useFormatPrefs } from "../ui/localized";

/** Sends a chosen file, marks it as kept so the library does not say it will be removed, and reports the last one. */
function useLogoUpload(ws: string, choose: (file: string) => void) {
  const [notKept, setNotKept] = useState(false);
  const expired = useSignIn();
  const keep = async (file: string) => {
    try {
      await keepFile(ws, file);
    } catch (error) {
      if (asApiError(error).state === "session_expired") expired();
      else setNotKept(true);
    }
  };
  const uploader = useUploader(ws, (file, _mime, _duplicate, _name, key) => {
    void keep(file);
    if (key === uploader.last.current) choose(file);
  });
  const uploading = uploader.entries.some(
    (entry) => entry.status === "uploading" && entry.key === uploader.last.current,
  );
  return { uploader, notKept, uploading };
}

/** The logo of the form: the one that is set or chosen, which a save sends. */
export function useLogo(ws: string, set: string | null) {
  const [id, setId] = useState(set);
  const [saved, setSaved] = useState(set);
  const { uploader, notKept, uploading } = useLogoUpload(ws, setId);
  const { facts, stopped, check } = useMediaFacts(ws, id === null ? [] : [id]);
  const row = id === null ? undefined : facts.get(id);
  // The logo already saved was accepted once; a newly chosen one is waited for until it is ready.
  const waiting = uploading || (id !== null && id !== saved && row?.state !== "ready");
  // An upload still on its way no longer changes the form.
  const settle = (next: string | null) => {
    uploader.last.current = -1;
    setId(next);
  };
  return {
    ...{ id, saved, row, waiting, notKept, uploader },
    changed: id !== saved,
    checkAgain: id !== null && row?.state !== "ready" && stopped.has(id) ? () => check(id) : undefined,
    remove: () => settle(null),
    restore: () => settle(saved),
    markSaved: (sent: string | null) => setSaved(sent),
  };
}
export type Logo = ReturnType<typeof useLogo>;

export function LogoPicture({ ws, row }: { ws: string; row: Media | undefined }) {
  const { t } = useLingui();
  // The place is held while the file is read, so what follows does not jump.
  if (!row) return <div data-testid="brand-logo-box" aria-hidden="true" className="size-24" />;
  if (!hasThumb(row)) return <DirText>{row.file_name}</DirText>;
  return (
    <img
      data-testid="brand-logo"
      src={`/api/v1/workspaces/${ws}/media/${row.id}/derivatives/thumb`}
      alt={t({ id: "org.branding.logo", message: "Logo" })}
      className="size-24 rounded-md border border-border object-contain p-2"
    />
  );
}

function LogoState({ logo }: { logo: Logo }) {
  if (logo.row?.state === "rejected")
    return (
      <p data-testid="brand-logo-failed" role="alert" className="text-danger">
        <Trans id="settings.brand.logo_failed">This file could not be processed. Choose another one.</Trans>
      </p>
    );
  return (
    <p role="status" className="text-sm text-text-muted">
      {logo.waiting ? (
        <span data-testid="brand-logo-waiting">
          <Trans id="settings.brand.logo_waiting">The logo is not ready yet. You can save once it is.</Trans>
        </span>
      ) : null}
    </p>
  );
}

function NoLogo({ removing }: { removing: boolean }) {
  if (removing)
    return (
      <p data-testid="brand-logo-removing">
        <Trans id="settings.brand.logo_removing">The logo is removed when you save.</Trans>
      </p>
    );
  return (
    <p>
      <Trans id="settings.brand.logo_none">This workspace has no logo of its own.</Trans>
    </p>
  );
}

function ChooseLogo({ logo }: { logo: Logo }) {
  return (
    <FileTrigger
      acceptedFileTypes={["image/png", "image/jpeg"]}
      onSelect={(picked) => picked && void logo.uploader.add([...picked])}
    >
      <Button data-testid="brand-logo-upload">
        <Trans id="org.branding.logo_choose">Choose a file</Trans>
      </Button>
    </FileTrigger>
  );
}

function LogoButtons({ logo, mayUpload }: { logo: Logo; mayUpload: boolean }) {
  const row = useRef<HTMLDivElement>(null);
  // Remove goes away with the logo, so focus moves to the button that stays.
  const remove = () => {
    row.current?.querySelector<HTMLElement>('[data-testid="brand-logo-upload"]')?.focus();
    logo.remove();
  };
  return (
    <div ref={row} className="flex flex-wrap gap-3">
      {mayUpload ? <ChooseLogo logo={logo} /> : null}
      {logo.saved !== null && logo.id !== logo.saved ? (
        <Button data-testid="brand-logo-saved" onPress={logo.restore}>
          <Trans id="settings.brand.logo_use_saved">Use the saved logo</Trans>
        </Button>
      ) : null}
      {logo.checkAgain ? (
        <Button data-testid="brand-logo-check" onPress={logo.checkAgain}>
          <Trans id="settings.brand.logo_check">Check again</Trans>
        </Button>
      ) : null}
      {logo.id === null ? null : (
        <Button data-testid="brand-logo-remove" onPress={remove}>
          <Trans id="org.branding.logo_remove">Remove the logo</Trans>
        </Button>
      )}
    </div>
  );
}

/** The largest logo file, in kilobytes and in pixels a side, in the reader's digits. */
export function useLogoLimits() {
  const prefs = useFormatPrefs();
  return {
    size: formatNumber(256, prefs),
    side: formatNumber(1024, prefs, { useGrouping: false }),
  };
}

export function LogoField({ ws, logo }: { ws: string; logo: Logo }) {
  const mayUpload = useCan(ws, "library.edit");
  const { size, side } = useLogoLimits();
  return (
    <section aria-labelledby="brand-logo-title" className="flex flex-col items-start gap-3">
      <h2 id="brand-logo-title" className="font-heading text-lg">
        <Trans id="org.branding.logo">Logo</Trans>
      </h2>
      {logo.id === null ? <NoLogo removing={logo.saved !== null} /> : <LogoPicture ws={ws} row={logo.row} />}
      <LogoState logo={logo} />
      <LogoButtons logo={logo} mayUpload={mayUpload} />
      {mayUpload ? (
        <p className="text-sm text-text-muted">
          <Trans id="settings.brand.logo_limits">
            A PNG or JPEG of at most {size} KB and {side} pixels on each side.
          </Trans>
        </p>
      ) : null}
      <Uploads entries={logo.uploader.entries} onRetry={logo.uploader.retry} />
      {logo.notKept ? (
        <p role="alert" className="text-danger">
          <Trans id="settings.brand.logo_not_kept">
            The logo was uploaded, but it is not among the files kept in the library. Open it in the library
            and choose to keep it.
          </Trans>
        </p>
      ) : null}
    </section>
  );
}
