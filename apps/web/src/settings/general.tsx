import { Trans, useLingui } from "@lingui/react/macro";
import { useRef, useState } from "react";
import { Form, Label, Radio, RadioGroup } from "react-aria-components";
import { useNavigate, useParams, useRevalidator } from "react-router";
import { z } from "zod";
import { useLoad } from "../account/use-load";
import { authCopy } from "../auth/auth-copy";
import { SubmitButton, useAction } from "../auth/auth-frame";
import { type ApiError, request } from "../http/client";
import { NotFoundPage } from "../pages/system-pages";
import { useShellData, type Workspace } from "../shell/shell-data";
import { Button } from "../ui/button";
import { ErrorPanel } from "../ui/error-panel";
import { LoadingStatus } from "../ui/loading-status";
import { Select } from "../ui/select";
import { TextField } from "../ui/text-field";
import { ZonePicker } from "../zones/zone-picker";
import { ArchiveControl } from "./archive";
import { BrandSettingsLink } from "./branding-link";
import { NotificationSettingsLink } from "./notifications";
import { SWATCHES } from "./swatches";
import { type WeekDraft, WeekFields } from "./week-fields";
import { AvatarPicker } from "./workspace-avatar";
import { WorkspaceNotes } from "./workspace-notes";

const MAX_NAME = 128;
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

const profileSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  colour: z.string().nullable(),
  default_tz: z.string(),
  lateness_tolerance_minutes: z.number().int(),
  week_start: z.number().int().nullable().default(null),
  weekend_days: z.array(z.number().int()).nullable().default(null),
  portal_default_locale: z.enum(["en", "ar"]).default("en"),
});
type Profile = z.infer<typeof profileSchema>;

interface Draft {
  name: string;
  slug: string;
  colour: string | null;
  zone: string;
  /** Minutes as typed: it stays text so a half-typed or wrong value is shown, not corrected. */
  lateness: string;
  week: WeekDraft;
  portalLocale: string;
}
const draftOf = (profile: Profile): Draft => ({
  name: profile.name,
  slug: profile.slug,
  colour: profile.colour,
  zone: profile.default_tz,
  lateness: String(profile.lateness_tolerance_minutes),
  week: { start: profile.week_start, weekend: profile.weekend_days },
  portalLocale: profile.portal_default_locale,
});

const LATENESS_MIN = 5;
const LATENESS_MAX = 1440;
// Arabic-Indic and Persian digits count as the digits they are.
const latinDigits = (text: string) =>
  text.replaceAll(/[٠-٩۰-۹]/g, (digit) => String((digit.codePointAt(0) ?? 0) & 0xf));
const latenessOf = (text: string): number | null => {
  const value = latinDigits(text).trim();
  if (!/^[0-9]+$/.test(value)) return null;
  const minutes = Number(value);
  return minutes >= LATENESS_MIN && minutes <= LATENESS_MAX ? minutes : null;
};

const sameDays = (a: readonly number[] | null, b: readonly number[] | null) =>
  a === null || b === null ? a === b : a.length === b.length && a.every((day, at) => day === b[at]);

function changesOf(draft: Draft, saved: Profile) {
  const changes: Record<string, string | number | readonly number[] | null> = {};
  if (draft.week.start !== saved.week_start) changes.week_start = draft.week.start;
  if (!sameDays(draft.week.weekend, saved.weekend_days)) changes.weekend_days = draft.week.weekend;
  if (draft.portalLocale !== saved.portal_default_locale) changes.portal_default_locale = draft.portalLocale;
  if (draft.name.trim() !== saved.name) changes.name = draft.name.trim();
  if (draft.slug.trim() !== saved.slug) changes.slug = draft.slug.trim();
  if (draft.colour !== null && draft.colour !== saved.colour) changes.colour = draft.colour;
  if (draft.zone !== saved.default_tz) changes.default_tz = draft.zone;
  const minutes = latenessOf(draft.lateness);
  if (minutes !== null && minutes !== saved.lateness_tolerance_minutes) {
    changes.lateness_tolerance_minutes = minutes;
  }
  return changes;
}

function saveCopy(error: ApiError) {
  const [min, max] = [LATENESS_MIN, LATENESS_MAX];
  if (error.details?.reason === "lateness_out_of_range")
    return {
      what: (
        <Trans id="settings.general.lateness_refused.what">The late publish window is out of range</Trans>
      ),
      meaning: (
        <Trans id="settings.general.lateness_refused.meaning">
          Enter a whole number of minutes from {min} to {max}. Nothing was changed.
        </Trans>
      ),
    };
  // A conflict with a reason (an archived workspace) is not a taken address name.
  if (error.code === "conflict" && !error.details?.reason)
    return {
      what: <Trans id="settings.general.slug_taken.what">That address name is already used</Trans>,
      meaning: (
        <Trans id="settings.general.slug_taken.meaning">
          Another client of this organization has it. Choose another. Nothing was changed.
        </Trans>
      ),
    };
  if (error.state === "forbidden")
    return {
      what: <Trans id="settings.general.forbidden.what">You can no longer change these settings</Trans>,
      meaning: <Trans id="settings.general.forbidden.meaning">Your role changed. Nothing was saved.</Trans>,
    };
  return authCopy("link", error);
}

function Colours({
  value,
  onChange,
  readOnly,
}: {
  value: string | null;
  onChange: (colour: string) => void;
  readOnly: boolean;
}) {
  const { i18n } = useLingui();
  return (
    <RadioGroup
      name="colour"
      value={value}
      onChange={onChange}
      isReadOnly={readOnly}
      className="flex flex-col gap-2"
    >
      <Label className="text-sm font-medium">
        <Trans id="settings.general.colour">Colour</Trans>
      </Label>
      <div className="flex flex-wrap gap-x-5 gap-y-2">
        {SWATCHES.map((swatch) => (
          <Radio
            key={swatch.colour}
            value={swatch.colour}
            className="flex min-h-6 pointer-coarse:min-h-11 items-center gap-3 rounded-md outline-offset-2 data-[focus-visible]:outline-2 data-[focus-visible]:outline-focus"
          >
            {({ isSelected }) => (
              <>
                <svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
                  <circle cx="12" cy="12" r="11" fill={swatch.colour} />
                  {isSelected ? (
                    <path d="M7 12.5l3.5 3.5L17 9" fill="none" stroke={swatch.label} strokeWidth="2.5" />
                  ) : null}
                </svg>
                {i18n._(swatch.name)}
              </>
            )}
          </Radio>
        ))}
      </div>
    </RadioGroup>
  );
}

function useGeneral(profile: Profile) {
  const navigate = useNavigate();
  const revalidator = useRevalidator();
  const [saved, setSaved] = useState(profile);
  const [draft, setDraft] = useState(draftOf(profile));
  const [done, setDone] = useState(false);
  const save = useAction(
    async () => {
      const body = changesOf(draft, saved);
      const answer = await request(profileSchema, `/api/v1/workspaces/${saved.id}`, {
        method: "PATCH",
        body,
      });
      // A failure to reload the lists is shown by the top bar; it is not a failed save.
      setSaved(answer);
      setDraft(draftOf(answer));
      setDone(true);
      void revalidator.revalidate();
    },
    (error) => {
      if (error.state === "session_expired")
        void navigate(`/sign-in?return-to=${encodeURIComponent(`/w/${saved.id}/settings/general`)}`);
      if (error.state === "forbidden") void revalidator.revalidate();
    },
  );
  const edit = (next: Partial<Draft>) => {
    setDraft((now) => ({ ...now, ...next }));
    setDone(false);
  };
  // A lateness text that is not a valid number is a change too: it must show as unsaved and be checked on submit.
  const dirty =
    Object.keys(changesOf(draft, saved)).length > 0 ||
    latinDigits(draft.lateness).trim() !== String(saved.lateness_tolerance_minutes);
  return { draft, edit, dirty, done, save, saved };
}

type Invalid = { name: boolean; slug: boolean; lateness: boolean };

function LatenessField({
  g,
  canEdit,
  invalid,
  onValid,
}: {
  g: ReturnType<typeof useGeneral>;
  canEdit: boolean;
  invalid: boolean;
  onValid: () => void;
}) {
  const { t } = useLingui();
  const [min, max] = [LATENESS_MIN, LATENESS_MAX];
  const bad = t({
    id: "settings.general.lateness_bad",
    message: `Enter a whole number of minutes from ${min} to ${max}.`,
  });
  return (
    <div className="flex flex-col gap-2">
      <TextField
        label={t({ id: "settings.general.lateness", message: "Late publish window (minutes)" })}
        name="lateness"
        placeholder={t({ id: "settings.ph.lateness", message: "120" })}
        inputMode="numeric"
        isReadOnly={!canEdit}
        value={g.draft.lateness}
        onChange={(lateness) => {
          g.edit({ lateness });
          onValid();
        }}
        {...(invalid ? { errorMessage: bad } : {})}
      />
      <p data-testid="lateness-hint" className="text-sm text-text-muted">
        <Trans id="settings.general.lateness_hint">
          Whole minutes, from {min} to {max}. The default is 120 minutes (2 hours). A post later than this is
          marked Missed, never sent late.
        </Trans>
      </p>
    </div>
  );
}

function TextFields({
  g,
  canEdit,
  invalid,
  onValid,
}: {
  g: ReturnType<typeof useGeneral>;
  canEdit: boolean;
  invalid: Invalid;
  onValid: (field: keyof Invalid) => void;
}) {
  const { t } = useLingui();
  const nameBad = t({ id: "onboarding.name_required", message: "Enter a name." });
  const slugBad = t({ id: "settings.slug_bad", message: "Use lowercase letters, digits and dashes." });
  return (
    <>
      <TextField
        label={t({ id: "settings.general.name", message: "Name" })}
        name="name"
        maxLength={MAX_NAME}
        isReadOnly={!canEdit}
        value={g.draft.name}
        onChange={(name) => {
          g.edit({ name });
          onValid("name");
        }}
        {...(invalid.name ? { errorMessage: nameBad } : {})}
      />
      <TextField
        label={t({ id: "settings.general.slug", message: "Address name" })}
        name="slug"
        ltr
        placeholder={t({ id: "settings.ph.slug", message: "my-agency" })}
        isReadOnly={!canEdit}
        value={g.draft.slug}
        onChange={(slug) => {
          g.edit({ slug });
          onValid("slug");
        }}
        {...(invalid.slug ? { errorMessage: slugBad } : {})}
      />
    </>
  );
}

function GeneralForm({ profile, canEdit }: { profile: Profile; canEdit: boolean }) {
  const { t } = useLingui();
  const form = useRef<HTMLFormElement>(null);
  const g = useGeneral(profile);
  const need = t({ id: "settings.need_admin", message: "You need the admin role to save changes." });
  const [invalid, setInvalid] = useState<Invalid>({ name: false, slug: false, lateness: false });
  const clear = (name: keyof Invalid) => setInvalid((now) => ({ ...now, [name]: false }));
  const submit = () => {
    // Enter in a field still submits while the button is unavailable.
    if (!canEdit) return;
    const bad = {
      name: g.draft.name.trim() === "",
      slug: !SLUG.test(g.draft.slug.trim()),
      lateness: latenessOf(g.draft.lateness) === null,
    };
    setInvalid(bad);
    const first = (["name", "slug", "lateness"] as const).find((field) => bad[field]);
    if (first) form.current?.querySelector<HTMLInputElement>(`input[name="${first}"]`)?.focus();
    else if (g.dirty) void g.save.run();
  };
  return (
    <Form
      ref={form}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
      className="flex max-w-md flex-col gap-5"
    >
      <TextFields g={g} canEdit={canEdit} invalid={invalid} onValid={clear} />
      <LatenessField g={g} canEdit={canEdit} invalid={invalid.lateness} onValid={() => clear("lateness")} />
      <Colours value={g.draft.colour} onChange={(colour) => g.edit({ colour })} readOnly={!canEdit} />
      <ZonePicker
        label={t({ id: "account.profile.zone", message: "Time zone" })}
        value={g.draft.zone}
        onChange={(zone) => g.edit({ zone })}
        isReadOnly={!canEdit}
      />
      <WeekFields value={g.draft.week} onChange={(week) => g.edit({ week })} readOnly={!canEdit} />
      <Select
        label={t({ id: "settings.general.portal_locale", message: "Language of client review pages" })}
        testId="portal-locale"
        value={g.draft.portalLocale}
        unavailable={!canEdit}
        onChange={(portalLocale) => g.edit({ portalLocale })}
        options={[
          { value: "en", label: "English" },
          { value: "ar", label: "العربية" },
        ]}
      />
      {canEdit ? (
        <SubmitButton pending={g.save.pending} online={g.save.online}>
          <Trans id="account.profile.save">Save</Trans>
        </SubmitButton>
      ) : (
        <Button aria-disabled reason={need}>
          <Trans id="account.profile.save">Save</Trans>
        </Button>
      )}
      <p role="status">
        {g.dirty ? <Trans id="settings.general.unsaved">Unsaved changes</Trans> : null}
        {!g.dirty && g.done ? <Trans id="account.profile.saved">Saved</Trans> : null}
      </p>
      {g.save.failure ? (
        <ErrorPanel focusOnMount error={g.save.failure} {...saveCopy(g.save.failure)} />
      ) : null}
    </Form>
  );
}

const WorkspaceHeading = () => (
  <h1 className="font-heading text-2xl">
    <Trans id="settings.general.title">General</Trans>
  </h1>
);

// The profile is read here because the workspace lists hold no colour or zone.
function General({ workspace }: { workspace: Workspace }) {
  const { state, reload } = useLoad(profileSchema, `/api/v1/workspaces/${workspace.id}`);
  const allowed = workspace.permissions.includes("settings.manage");
  // An archived workspace is read-only; the banner above offers Restore.
  const canEdit = allowed && !workspace.archived_at;
  return (
    <>
      <WorkspaceHeading />
      <NotificationSettingsLink workspace={workspace.id} />
      {workspace.organization_type === "personal" ? null : <BrandSettingsLink workspace={workspace.id} />}
      <AvatarPicker workspace={workspace} canEdit={canEdit} />
      {state.status === "loading" ? (
        <LoadingStatus
          shape="form"
          label={<Trans id="system.loading">Loading</Trans>}
          retry={reload}
          reserve="min-h-[60rem]"
        />
      ) : null}
      {state.status === "failed" ? (
        <ErrorPanel focusOnMount error={state.error} onRetry={reload} {...authCopy("link", state.error)} />
      ) : null}
      {state.status === "done" ? <GeneralForm profile={state.data} canEdit={canEdit} /> : null}
      {workspace.permissions.includes("posts.view") ? (
        <WorkspaceNotes workspace={workspace.id} canEdit={canEdit} />
      ) : null}
      {workspace.archived_at ? null : <ArchiveControl workspace={workspace} />}
    </>
  );
}

export function GeneralPage() {
  const { ws } = useParams();
  const data = useShellData();
  if ("error" in data) return <WorkspaceHeading />;
  const workspace = data.workspaces.find((candidate) => candidate.id === ws);
  return workspace ? <General workspace={workspace} /> : <NotFoundPage />;
}
