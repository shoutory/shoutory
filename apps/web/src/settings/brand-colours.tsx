import { Trans, useLingui } from "@lingui/react/macro";
import { brandFailures, HEX_COLOR } from "@shoutory/core/branding/contrast";
import { z } from "zod";
import type { ApiError } from "../http/client";
import { formatNumber } from "../i18n/i18n";
import { Banner } from "../ui/banner";
import { ColourField } from "../ui/colour-field";
import { ErrorPanel } from "../ui/error-panel";
import { useFormatPrefs } from "../ui/localized";

const colourSet = z.object({ primary: z.string(), on_primary: z.string() });
export const brandColours = z.object({ light: colourSet, dark: colourSet }).nullable();
export type BrandColours = z.infer<typeof brandColours>;

const FIELDS = ["light_primary", "light_on_primary", "dark_primary", "dark_on_primary"] as const;
type Field = (typeof FIELDS)[number];
export type ColourDraft = Record<Field, string>;

export const NO_COLOURS: ColourDraft = {
  light_primary: "",
  light_on_primary: "",
  dark_primary: "",
  dark_on_primary: "",
};

export const colourDraftOf = (colours: BrandColours): ColourDraft => ({
  light_primary: colours?.light.primary ?? "",
  light_on_primary: colours?.light.on_primary ?? "",
  dark_primary: colours?.dark.primary ?? "",
  dark_on_primary: colours?.dark.on_primary ?? "",
});

// The colours as the server takes them: all four or none; a half-filled set is a person's mistake, named before anything
// is sent.
export function coloursOf(draft: ColourDraft): { ok: true; colours: BrandColours } | { ok: false } {
  const filled = FIELDS.filter((field) => draft[field] !== "");
  if (filled.length === 0) return { ok: true, colours: null };
  if (filled.length < FIELDS.length || FIELDS.some((field) => !HEX_COLOR.test(draft[field]))) {
    return { ok: false };
  }
  return {
    ok: true,
    colours: {
      light: { primary: draft.light_primary, on_primary: draft.light_on_primary },
      dark: { primary: draft.dark_primary, on_primary: draft.dark_on_primary },
    },
  };
}

export function useColourLabels(): readonly { field: Field; label: string }[] {
  const { t } = useLingui();
  const labels: Record<Field, string> = {
    light_primary: t({ id: "org.branding.light_primary", message: "Primary colour, light theme" }),
    light_on_primary: t({ id: "org.branding.light_on_primary", message: "Text on primary, light theme" }),
    dark_primary: t({ id: "org.branding.dark_primary", message: "Primary colour, dark theme" }),
    dark_on_primary: t({ id: "org.branding.dark_on_primary", message: "Text on primary, dark theme" }),
  };
  return FIELDS.map((field) => ({ field, label: labels[field] }));
}

export function ColourFields({
  value,
  onChange,
}: {
  value: ColourDraft;
  onChange: (next: ColourDraft) => void;
}) {
  const { t } = useLingui();
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {useColourLabels().map(({ field, label }) => (
        <ColourField
          key={field}
          label={label}
          name={field}
          testId={`branding-${field}`}
          placeholder={t({ id: "org.branding.ph.colour", message: "#1a73e8" })}
          value={value[field]}
          onChange={(colour) => onChange({ ...value, [field]: colour })}
          {...(value[field] !== "" && !HEX_COLOR.test(value[field])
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

export function contrastPairs(error: ApiError): string[] {
  return error.details?.reason === "contrast" ? [...(error.lists?.pairs ?? [])].map(String) : [];
}

export function ContrastFailure({ error }: { error: ApiError }) {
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
          {contrastPairs(error).map((pair) => (
            <span key={pair} className="block">
              <PairWords pair={pair} />
            </span>
          ))}
        </>
      }
    />
  );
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

function ContrastNote({ colours }: { colours: BrandColours }) {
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
export function LiveNotes({ draft, colours }: { draft: ColourDraft; colours: BrandColours }) {
  const notHex = FIELDS.some((field) => draft[field] !== "" && !HEX_COLOR.test(draft[field]));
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
