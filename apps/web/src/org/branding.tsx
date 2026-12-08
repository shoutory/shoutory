import { setupI18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import { brandFailures, HEX_COLOR } from "@shoutory/core/branding/contrast";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Form } from "react-aria-components";
import { useParams } from "react-router";
import { z } from "zod";
import { useLoad } from "../account/use-load";
import { SubmitButton } from "../auth/auth-frame";
import { LibraryDialog } from "../features/composer/library-dialog";
import { type ApiError, request } from "../http/client";
import { catalogOf, formatNumber, type Locale } from "../i18n/i18n";
import { NotFoundPage } from "../pages/system-pages";
import { changeCopy, Listed, useChange, useHeadingFocus } from "../settings/member-actions";
import { type Organization, useShellData } from "../shell/shell-data";
import { Banner } from "../ui/banner";
import { BrandScope } from "../ui/brand";
import { Button } from "../ui/button";
import { ColourField } from "../ui/colour-field";
import { DirText } from "../ui/dir-text";
import { ErrorPanel } from "../ui/error-panel";
import { LoadingStatus } from "../ui/loading-status";
import { useFormatPrefs } from "../ui/localized";
import { Select } from "../ui/select";
import { TextField } from "../ui/text-field";

const colourSet = z.object({ primary: z.string(), on_primary: z.string() });
const config = z.object({
  product_name: z.string().nullable(),
  colours: z.object({ light: colourSet, dark: colourSet }).nullable(),
  logo: z.object({ workspace_id: z.string(), media_id: z.string() }).nullable(),
  sender: z
    .object({
      address: z.string(),
      name: z.string().nullable(),
      verified_at: z.string().nullable(),
      challenge: z.object({ name: z.string(), value: z.string() }),
    })
    .nullable(),
});
type Config = z.infer<typeof config>;
const checked = z.object({
  status: z.enum(["verified", "not_verified", "unknown"]),
  records: z.array(z.object({ kind: z.string(), state: z.string(), name: z.string() })),
});
type Checked = z.infer<typeof checked>;
const done = z.unknown();

const path = (org: Organization, tail = "") => `/api/v1/organizations/${org.id}/branding${tail}`;
// A TXT value or a record name has no space to break at.
const BREAKS = "[overflow-wrap:anywhere]";
const FIELDS = ["light_primary", "light_on_primary", "dark_primary", "dark_on_primary"] as const;
type Field = (typeof FIELDS)[number];

interface Draft {
  name: string;
  colours: Record<Field, string>;
  logo: { workspace_id: string; media_id: string; file_name: string | null } | null;
  address: string;
  sender: string;
}

const draftOf = (data: Config): Draft => ({
  name: data.product_name ?? "",
  colours: {
    light_primary: data.colours?.light.primary ?? "",
    light_on_primary: data.colours?.light.on_primary ?? "",
    dark_primary: data.colours?.dark.primary ?? "",
    dark_on_primary: data.colours?.dark.on_primary ?? "",
  },
  logo: data.logo ? { ...data.logo, file_name: null } : null,
  address: data.sender?.address ?? "",
  sender: data.sender?.name ?? "",
});

const BLANK: Draft = {
  name: "",
  colours: { light_primary: "", light_on_primary: "", dark_primary: "", dark_on_primary: "" },
  logo: null,
  address: "",
  sender: "",
};

// The colours as the server takes them: all four or none; a half-filled set is a person's mistake, named before anything
// is sent.
type Parsed = { ok: true; colours: Config["colours"] } | { ok: false };
function coloursOf(colours: Draft["colours"]): Parsed {
  const filled = FIELDS.filter((field) => colours[field] !== "");
  if (filled.length === 0) return { ok: true, colours: null };
  if (filled.length < FIELDS.length || FIELDS.some((field) => !HEX_COLOR.test(colours[field]))) {
    return { ok: false };
  }
  return {
    ok: true,
    colours: {
      light: { primary: colours.light_primary, on_primary: colours.light_on_primary },
      dark: { primary: colours.dark_primary, on_primary: colours.dark_on_primary },
    },
  };
}

// What the server refuses for colour is a pair of a theme: each is named in words with the ratio it has.
const PAIRS = ["light:on_primary", "dark:on_primary", "light:focus_ring", "dark:focus_ring"] as const;
type Pair = (typeof PAIRS)[number];
const isPair = (pair: string): pair is Pair => PAIRS.some((known) => known === pair);

function PairWords({ pair }: { pair: string }) {
  if (!isPair(pair)) return <Trans id="org.branding.pair.other">A pair of colours</Trans>;
  switch (pair) {
    case "light:on_primary":
      return (
        <Trans id="org.branding.pair.light_on_primary">Text on the primary colour in the light theme</Trans>
      );
    case "dark:on_primary":
      return (
        <Trans id="org.branding.pair.dark_on_primary">Text on the primary colour in the dark theme</Trans>
      );
    case "light:focus_ring":
      return <Trans id="org.branding.pair.light_focus">The focus ring in the light theme</Trans>;
    case "dark:focus_ring":
      return <Trans id="org.branding.pair.dark_focus">The focus ring in the dark theme</Trans>;
  }
}

// The ratio is cut, not rounded, so a pair just below its minimum never reads as having reached it.
function Ratio({ ratio, minimum }: { ratio: number; minimum: number }) {
  const prefs = useFormatPrefs();
  const options = { minimumFractionDigits: 1, maximumFractionDigits: 1 };
  const shown = formatNumber(Math.floor(ratio * 10) / 10, prefs, options);
  const least = formatNumber(minimum, prefs, options);
  return (
    <Trans id="org.branding.ratio">
      ({shown} / {least})
    </Trans>
  );
}

function contrastPairs(error: ApiError): string[] {
  return error.details?.reason === "contrast" ? [...(error.lists?.pairs ?? [])].map(String) : [];
}

function BrandingFailure({ error }: { error: ApiError | null }) {
  if (error === null) return null;
  const pairs = contrastPairs(error);
  if (pairs.length > 0) {
    return (
      <ErrorPanel
        focusOnMount
        error={error}
        what={<Trans id="org.branding.contrast.what">These colours are too faint to read</Trans>}
        meaning={
          <>
            <Trans id="org.branding.contrast.meaning">
              Choose colours with more contrast. Nothing was changed. Too faint:
            </Trans>{" "}
            {pairs.map((pair) => (
              <span key={pair} className="block">
                <PairWords pair={pair} />
              </span>
            ))}
          </>
        }
      />
    );
  }
  if (error.code === "validation_failed") {
    return (
      <ErrorPanel
        focusOnMount
        error={error}
        what={<Trans id="org.branding.invalid.what">Something in the form cannot be used</Trans>}
        meaning={
          <Trans id="org.branding.invalid.meaning">
            A logo must be a PNG or JPEG of at most 256 KiB and 1024 pixels on each side. Names and the sender
            address must be on one line, without quotes. Nothing was changed.
          </Trans>
        }
      />
    );
  }
  return <ErrorPanel focusOnMount error={error} {...changeCopy(error)} />;
}

function Preview({ draft, org, colours }: { draft: Draft; org: Organization; colours: Config["colours"] }) {
  const [locale, setLocale] = useState<Locale>("en");
  const { t } = useLingui();
  const [bundle, setBundle] = useState<ReturnType<typeof setupI18n> | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    void attempt;
    setFailed(false);
    catalogOf(locale).then(
      (messages) => {
        if (!current) return;
        const next = setupI18n();
        next.load(locale, messages);
        next.activate(locale);
        setBundle(next);
      },
      () => current && setFailed(true),
    );
    return () => {
      current = false;
    };
  }, [locale, attempt]);
  return (
    <section className="flex flex-col gap-3" aria-labelledby="branding-preview-title">
      <h2 id="branding-preview-title" className="font-heading text-xl">
        <Trans id="org.branding.preview.title">Preview</Trans>
      </h2>
      <fieldset className="flex gap-2">
        <legend className="sr-only">
          {t({ id: "org.branding.preview.language", message: "Preview language" })}
        </legend>
        {(["en", "ar"] as const).map((one) => (
          <Button
            key={one}
            data-testid={`branding-preview-${one}`}
            aria-pressed={locale === one}
            onPress={() => setLocale(one)}
          >
            {one === "en" ? <DirText lang="en">English</DirText> : <DirText lang="ar">العربية</DirText>}
          </Button>
        ))}
      </fieldset>
      {failed ? (
        <div
          role="alert"
          data-testid="branding-preview-failed"
          className="flex min-h-64 flex-col items-start gap-3 rounded-md border border-border p-4"
        >
          <p>
            <Trans id="org.branding.preview.failed">The preview could not be loaded.</Trans>
          </p>
          <Button onPress={() => setAttempt((now) => now + 1)}>
            <Trans id="share.retry">Try again</Trans>
          </Button>
        </div>
      ) : null}
      {bundle === null && !failed ? (
        <div data-testid="branding-preview-waiting" className="min-h-64 rounded-md border border-border p-4">
          <LoadingStatus
            shape="detail"
            label={<Trans id="org.branding.preview.loading">Loading the preview</Trans>}
          />
        </div>
      ) : null}
      {bundle === null ? null : (
        <I18nProvider i18n={bundle}>
          <PreviewCards
            locale={bundle.locale === "ar" ? "ar" : "en"}
            draft={draft}
            org={org}
            colours={colours}
          />
        </I18nProvider>
      )}
    </section>
  );
}

function PreviewCards({
  locale,
  draft,
  org,
  colours,
}: {
  locale: Locale;
  draft: Draft;
  org: Organization;
  colours: Config["colours"];
}) {
  const logo = draft.logo
    ? `/api/v1/workspaces/${draft.logo.workspace_id}/media/${draft.logo.media_id}/derivatives/thumb`
    : null;
  const name = draft.name === "" ? org.name : draft.name;
  return (
    <BrandScope colours={colours}>
      <div
        dir={locale === "ar" ? "rtl" : "ltr"}
        lang={locale}
        data-testid="branding-preview"
        className="flex flex-col gap-4 rounded-md border border-border bg-bg p-4"
      >
        <header className="flex items-center gap-3 border-b border-border pb-3">
          {logo ? (
            <img
              src={logo}
              alt=""
              width={160}
              height={40}
              loading="lazy"
              decoding="async"
              className="h-10 w-auto max-w-40 object-contain"
            />
          ) : null}
          <span className="font-heading text-lg">
            <DirText>{name}</DirText>
          </span>
        </header>
        <p>
          <Trans id="org.branding.preview.waiting">Posts are waiting for your review</Trans>
        </p>
        <div>
          <span className="inline-block rounded-md bg-primary px-4 py-2 text-on-primary">
            <Trans id="org.branding.preview.approve">Approve</Trans>
          </span>
        </div>
        <div className="rounded-md border border-border bg-surface">
          <div className="h-1 rounded-t-md bg-primary" />
          <p className="p-3 text-sm">
            <DirText>{name}</DirText>
            {" · "}
            <Trans id="org.branding.preview.mail">You have been sent posts to review.</Trans>
          </p>
        </div>
      </div>
    </BrandScope>
  );
}

function ColourFields({ draft, set }: { draft: Draft; set: (next: Partial<Draft>) => void }) {
  const { t } = useLingui();
  const labels: Record<Field, string> = {
    light_primary: t({ id: "org.branding.light_primary", message: "Primary colour, light theme" }),
    light_on_primary: t({ id: "org.branding.light_on_primary", message: "Text on primary, light theme" }),
    dark_primary: t({ id: "org.branding.dark_primary", message: "Primary colour, dark theme" }),
    dark_on_primary: t({ id: "org.branding.dark_on_primary", message: "Text on primary, dark theme" }),
  };
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {FIELDS.map((field) => (
        <ColourField
          key={field}
          label={labels[field]}
          name={field}
          testId={`branding-${field}`}
          placeholder={t({ id: "org.branding.ph.colour", message: "#1a73e8" })}
          value={draft.colours[field]}
          onChange={(value) => set({ colours: { ...draft.colours, [field]: value } })}
          {...(draft.colours[field] !== "" && !HEX_COLOR.test(draft.colours[field])
            ? {
                errorMessage: t({
                  id: "org.branding.hex_bad",
                  message: "Use six lower-case hex digits after #, like #0b5fd1.",
                }),
              }
            : {})}
        />
      ))}
    </div>
  );
}

function LogoField({
  org,
  draft,
  set,
}: {
  org: Organization;
  draft: Draft;
  set: (next: Partial<Draft>) => void;
}) {
  const { t } = useLingui();
  const data = useShellData();
  const [open, setOpen] = useState(false);
  const workspaces = "error" in data ? [] : data.workspaces.filter((w) => w.organization_id === org.id);
  const [workspace, setWorkspace] = useState(draft.logo?.workspace_id ?? workspaces[0]?.id ?? "");
  return (
    <div className="flex flex-col gap-3">
      <h3 className="text-sm font-medium">
        <Trans id="org.branding.logo">Logo</Trans>
      </h3>
      <Select
        label={t({ id: "org.branding.logo_workspace", message: "Take the logo from the files of" })}
        value={workspace}
        onChange={setWorkspace}
        options={workspaces.map((w) => ({ value: w.id, label: w.name }))}
        testId="branding-logo-workspace"
      />
      <div className="flex flex-wrap items-center gap-3">
        <Button
          data-testid="branding-logo-choose"
          aria-disabled={workspace === ""}
          {...(workspace === ""
            ? {
                reason: t({
                  id: "org.branding.logo_no_workspace",
                  message: "This organization has no workspace to take a logo from.",
                }),
              }
            : {})}
          onPress={() => setOpen(true)}
        >
          <Trans id="org.branding.logo_choose">Choose a file</Trans>
        </Button>
        {draft.logo ? (
          <>
            <span data-testid="branding-logo-chosen" className={BREAKS}>
              {draft.logo.file_name === null ? (
                <Trans id="org.branding.logo_set">Logo set</Trans>
              ) : (
                <DirText>{draft.logo.file_name}</DirText>
              )}
            </span>
            <Button data-testid="branding-logo-remove" onPress={() => set({ logo: null })}>
              <Trans id="org.branding.logo_remove">Remove the logo</Trans>
            </Button>
          </>
        ) : (
          <span className="text-sm text-text-muted">
            <Trans id="org.branding.logo_none">No logo. Clients see the name only.</Trans>
          </span>
        )}
      </div>
      {open && workspace !== "" ? (
        <LibraryDialog
          workspace={workspace}
          chosen={draft.logo ? [draft.logo.media_id] : []}
          onAdd={(row) => {
            set({ logo: { workspace_id: workspace, media_id: row.id, file_name: row.file_name } });
            setOpen(false);
          }}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </div>
  );
}

const bodyOf = (draft: Draft, colours: Config["colours"]) => ({
  product_name: draft.name.trim() === "" ? null : draft.name.trim(),
  colours,
  logo: draft.logo ? { workspace_id: draft.logo.workspace_id, media_id: draft.logo.media_id } : null,
  sender:
    draft.address.trim() === ""
      ? null
      : {
          address: draft.address.trim(),
          name: draft.sender.trim() === "" ? draft.name.trim() : draft.sender.trim(),
        },
});

function SenderFields({
  draft,
  set,
  nameMissing,
}: {
  draft: Draft;
  set: (next: Partial<Draft>) => void;
  nameMissing: boolean;
}) {
  const { t } = useLingui();
  return (
    <>
      <TextField
        label={t({ id: "org.branding.sender_address", message: "Sender address for client mail" })}
        name="sender_address"
        testId="branding-sender-address"
        placeholder={t({ id: "org.branding.ph.sender_address", message: "hello@agency.com" })}
        ltr
        type="email"
        value={draft.address}
        onChange={(address) => set({ address })}
      />
      <TextField
        label={t({ id: "org.branding.sender_name", message: "Sender name" })}
        name="sender_name"
        testId="branding-sender-name"
        placeholder={t({ id: "org.branding.ph.sender_name", message: "Agency name" })}
        value={draft.sender}
        onChange={(sender) => set({ sender })}
        {...(nameMissing
          ? {
              errorMessage: t({
                id: "org.branding.sender_name_missing",
                message: "Enter a sender name, or a product name to use for it.",
              }),
            }
          : {})}
      />
    </>
  );
}

function Fields({
  draft,
  set,
  nameMissing,
}: {
  draft: Draft;
  set: (next: Partial<Draft>) => void;
  nameMissing: boolean;
}) {
  const { t } = useLingui();
  return (
    <>
      <TextField
        label={t({ id: "org.branding.name", message: "Product name shown to clients" })}
        name="product_name"
        testId="branding-name"
        value={draft.name}
        onChange={(name) => set({ name })}
      />
      <ColourFields draft={draft} set={set} />
      <SenderFields draft={draft} set={set} nameMissing={nameMissing} />
    </>
  );
}

function ContrastNote({ colours }: { colours: Config["colours"] }) {
  if (colours === null) return null;
  const failures = brandFailures({
    light: { primary: colours.light.primary, onPrimary: colours.light.on_primary },
    dark: { primary: colours.dark.primary, onPrimary: colours.dark.on_primary },
  });
  if (failures.length === 0) return null;
  return (
    <Banner tone="attention" announce={false}>
      <Trans id="org.branding.contrast.live">These colours are too faint and will be refused:</Trans>{" "}
      {failures.map((f) => (
        <span key={`${f.theme}:${f.pair}`} className="block">
          <PairWords pair={`${f.theme}:${f.pair}`} /> <Ratio ratio={f.ratio} minimum={f.minimum} />
        </span>
      ))}
    </Banner>
  );
}

// One status region, on the page from the start, speaks what typing the colours finds: a region that appears with its
// text is not reliably announced.
function LiveNotes({ draft, colours }: { draft: Draft; colours: Config["colours"] }) {
  const notHex = FIELDS.some((field) => draft.colours[field] !== "" && !HEX_COLOR.test(draft.colours[field]));
  return (
    <div role="status" data-testid="branding-live" className="flex flex-col gap-3">
      {notHex ? (
        <p className="sr-only">
          <Trans id="org.branding.hex_bad">Use six lower-case hex digits after #, like #0b5fd1.</Trans>
        </p>
      ) : null}
      <ContrastNote colours={colours} />
    </div>
  );
}

function SenderPanel({ org, data, reload }: { org: Organization; data: Config; reload: () => void }) {
  const sender = data.sender;
  const [result, setResult] = useState<Checked | null>(null);
  const check = useChange(async () => {
    setResult(await request(checked, path(org, "/sender/check"), { method: "POST", body: {} }));
    reload();
  });
  if (sender === null) return null;
  return (
    <section className="flex flex-col gap-3" data-testid="branding-sender-panel">
      <h2 className="font-heading text-xl">
        <Trans id="org.branding.sender_status">Sender status</Trans>
      </h2>
      {sender.verified_at ? (
        <p role="status" data-testid="branding-sender-verified">
          <Trans id="org.branding.sender_verified">
            Verified. Client mail comes from <DirText dir="ltr">{sender.address}</DirText>.
          </Trans>
        </p>
      ) : (
        <Banner tone="attention">
          <Trans id="org.branding.sender_unverified">
            Not verified yet. Until it is, client mail comes from the default sender.
          </Trans>
        </Banner>
      )}
      <p>
        <Trans id="org.branding.sender_records">
          Add this TXT record to the domain of the address, and keep SPF and DKIM set up with your mail
          provider:
        </Trans>
      </p>
      <p className={BREAKS} dir="ltr" data-testid="branding-record">
        {sender.challenge.name} = {sender.challenge.value}
      </p>
      <div>
        <Button
          data-testid="branding-check"
          busy={check.pending}
          aria-disabled={check.pending || !check.online}
          onPress={() => void check.run()}
        >
          <Trans id="org.branding.check">Check now</Trans>
        </Button>
      </div>
      {check.failure ? (
        <ErrorPanel focusOnMount error={check.failure} {...changeCopy(check.failure)} />
      ) : null}
      {result ? <CheckedRecords result={result} /> : null}
    </section>
  );
}

function CheckedRecords({ result }: { result: Checked }) {
  return (
    <div role="status" data-testid="branding-check-result" className="flex flex-col gap-2">
      <p>
        {result.status === "verified" ? (
          <Trans id="org.branding.result_verified">The sender is verified.</Trans>
        ) : null}
        {result.status === "not_verified" ? (
          <Trans id="org.branding.result_not">Not verified. Something is missing:</Trans>
        ) : null}
        {result.status === "unknown" ? (
          <Trans id="org.branding.result_unknown">
            Could not be checked right now. Nothing was changed. Try again later.
          </Trans>
        ) : null}
      </p>
      <ul className="flex flex-col gap-1">
        {result.records.map((record) => (
          <li key={record.kind} data-testid={`branding-record-${record.kind}`}>
            <RecordWords kind={record.kind} state={record.state} />
          </li>
        ))}
      </ul>
    </div>
  );
}

function RecordWords({ kind, state }: { kind: string; state: string }) {
  const word =
    state === "present" ? (
      <Trans id="org.branding.state.present">found</Trans>
    ) : state === "missing" ? (
      <Trans id="org.branding.state.missing">missing</Trans>
    ) : state === "not_checked" ? (
      <Trans id="org.branding.state.not_checked">not set up on this instance</Trans>
    ) : (
      <Trans id="org.branding.state.unchecked">could not be checked</Trans>
    );
  return (
    <>
      <DirText dir="ltr">{kind}</DirText>: {word}
    </>
  );
}

function ResetButton({ org, onDone }: { org: Organization; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const impact = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open) impact.current?.focus();
  }, [open]);
  const reset = useChange(async () => {
    await request(done, path(org), { method: "PUT", body: bodyOf(BLANK, null) });
    setOpen(false);
    onDone();
  });
  return (
    <div className="flex flex-col gap-3">
      <div>
        <Button data-testid="branding-reset" onPress={() => setOpen(true)}>
          <Trans id="org.branding.reset">Reset to the default look</Trans>
        </Button>
      </div>
      {open ? (
        <Banner tone="attention">
          <div
            ref={impact}
            tabIndex={-1}
            className="flex flex-col gap-3 outline-none"
            data-testid="branding-reset-impact"
          >
            <p>
              <Trans id="org.branding.reset_impact">
                Clients will see the default look and the default sender again. Mail already sent is not
                changed. Your logo, colours, name and sender are cleared.
              </Trans>
            </p>
            <div className="flex flex-wrap gap-3">
              <Button
                data-testid="branding-reset-confirm"
                busy={reset.pending}
                aria-disabled={reset.pending || !reset.online}
                onPress={() => void reset.run()}
              >
                <Trans id="org.branding.reset_confirm">Reset</Trans>
              </Button>
              <Button onPress={() => setOpen(false)}>
                <Trans id="members.dismiss">Not now</Trans>
              </Button>
            </div>
            {reset.failure ? <BrandingFailure error={reset.failure} /> : null}
          </div>
        </Banner>
      ) : null}
    </div>
  );
}

function BrandingForm({ org, data, reload }: { org: Organization; data: Config; reload: () => void }) {
  const [draft, setDraft] = useState<Draft>(() => draftOf(data));
  const [saved, setSaved] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const [tried, setTried] = useState(false);
  const parsed = coloursOf(draft.colours);
  const nameMissing = draft.address.trim() !== "" && draft.name.trim() === "" && draft.sender.trim() === "";
  const colours = parsed.ok ? parsed.colours : null;
  const save = useChange(async () => {
    const body = bodyOf(draft, colours);
    await request(done, path(org), { method: "PUT", body });
    // The form shows what was stored, set here rather than by the read that follows, so what was typed since stays.
    setDraft((now) => ({
      ...now,
      name: body.product_name ?? "",
      address: body.sender?.address ?? "",
      sender: body.sender?.name ?? "",
    }));
    setSaved(true);
    reload();
  });
  const set = (next: Partial<Draft>) => {
    setSaved(false);
    setDraft((now) => ({ ...now, ...next }));
  };
  return (
    <div className="flex flex-col gap-8">
      <Form
        onSubmit={(event) => {
          event.preventDefault();
          setInvalid(!parsed.ok);
          setTried(true);
          if (parsed.ok && !nameMissing) void save.run();
        }}
        className="flex flex-col gap-4"
      >
        <Fields draft={draft} set={set} nameMissing={tried && nameMissing} />
        <LogoField org={org} draft={draft} set={set} />
        <LiveNotes draft={draft} colours={colours} />
        {invalid ? (
          <Banner tone="danger">
            <Trans id="org.branding.colours_incomplete">
              Fill all four colours with six-digit hex values, or clear all four. Nothing was changed.
            </Trans>
          </Banner>
        ) : null}
        <BrandingFailure error={save.failure} />
        <p role="status" data-testid="branding-saved" className="text-sm text-text-muted">
          {saved ? <Trans id="org.branding.saved">Saved</Trans> : null}
        </p>
        <SubmitButton pending={save.pending} online={save.online}>
          <Trans id="org.branding.save">Save branding</Trans>
        </SubmitButton>
      </Form>
      <SenderPanel org={org} data={data} reload={reload} />
      <Preview draft={draft} org={org} colours={colours} />
      <ResetButton
        org={org}
        onDone={() => {
          setDraft(BLANK);
          setSaved(false);
          reload();
        }}
      />
    </div>
  );
}

function Loaded({ org }: { org: Organization }) {
  const heading = useHeadingFocus();
  const { state, reload, refresh } = useLoad(config, path(org));
  return (
    <>
      <h1 ref={heading.ref} tabIndex={-1} className="font-heading text-2xl outline-none">
        <Trans id="org.branding.title">Branding</Trans>
      </h1>
      <p className="text-sm text-text-muted">
        <Trans id="org.branding.intro">
          Your clients see this on the review page, the share pages and the review mail. The security texts of
          those pages do not change.
        </Trans>
      </p>
      <Listed state={state} reload={reload} shape="form" reserve="min-h-56">
        {(data) => <BrandingForm key={org.id} org={org} data={data} reload={refresh} />}
      </Listed>
    </>
  );
}

export function OrganizationBrandingPage(): ReactNode {
  const { org: id } = useParams();
  const data = useShellData();
  if ("error" in data) return null;
  const org = data.organizations.find((candidate) => candidate.id === id);
  if (!org || org.type === "personal") return <NotFoundPage />;
  if (org.org_role !== "owner" && org.org_role !== "admin") {
    return (
      <>
        <h1 className="font-heading text-2xl">
          <Trans id="org.branding.title">Branding</Trans>
        </h1>
        <p>
          <Trans id="org.branding.need_admin">
            Only an owner or admin of this organization can see this page.
          </Trans>
        </p>
      </>
    );
  }
  return <Loaded org={org} />;
}
