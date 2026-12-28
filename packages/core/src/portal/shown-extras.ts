import { z } from "zod";
import type { VariantView } from "../approval/view-model.js";

// What a person outside the workspace is shown besides the text and the files: the settings that are published text,
// the warning, the sensitive mark and the card. No other setting leaves, and the card's picture is named by its id alone.
export const shownExtrasShape = {
  settings: z.array(z.strictObject({ key: z.string(), value: z.string() })).optional(),
  warning: z.string().optional(),
  sensitive: z.boolean().optional(),
  card: z
    .strictObject({
      uri: z.string(),
      title: z.string(),
      description: z.string(),
      image_media_id: z.uuid().optional(),
    })
    .optional(),
};

/** A file of a post. `copy` is the smaller one the channel is sent, and whether it has been made. */
export const shownFile = z.strictObject({
  media_id: z.uuid(),
  alt_text: z.string().nullable(),
  copy: z.strictObject({ profile: z.string(), ready: z.boolean() }).optional(),
});

export function shownFiles({ media }: VariantView, readyCopies: readonly string[] = []) {
  return media.map(({ media_id, alt_text, profile }) => {
    const ready = readyCopies.includes(`${media_id.toLowerCase()}/${profile}`);
    return { media_id, alt_text, ...(profile ? { copy: { profile, ready } } : {}) };
  });
}

const shown = z.object(shownExtrasShape);
export type ShownExtras = z.infer<typeof shown>;

/** The settings a provider names as published text, as its content warning and as its mark of sensitive files. */
export interface SettingMarks {
  readonly settingsText?: Readonly<Record<string, unknown>> | undefined;
  readonly warningSetting?: string | undefined;
  readonly sensitiveSetting?: string | undefined;
}

/** The providers of this install, of which only the named settings are read. */
export type MarksByProvider = Readonly<Record<string, { readonly manifest: SettingMarks }>>;

export function shownExtras({ settings, card }: VariantView, marks: SettingMarks = {}): ShownExtras {
  const setTo = (key: string | undefined) => settings.find((setting) => setting.key === key)?.value;
  const warning = setTo(marks.warningSetting);
  const texts = Object.keys(marks.settingsText ?? {}).flatMap((key) => {
    const value = setTo(key);
    return typeof value === "string" && value !== "" ? [{ key, value }] : [];
  });
  return {
    ...(texts.length > 0 ? { settings: texts } : {}),
    ...(typeof warning === "string" && warning !== "" ? { warning } : {}),
    ...(setTo(marks.sensitiveSetting) === true ? { sensitive: true } : {}),
    ...(card
      ? {
          card: {
            uri: card.uri,
            title: card.title,
            description: card.description,
            ...(card.image ? { image_media_id: card.image.media_id } : {}),
          },
        }
      : {}),
  };
}
