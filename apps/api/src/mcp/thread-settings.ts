import { z } from "zod";

// The later parts of a thread and each channel's own settings, as a tool takes them. The route that saves the post
// judges both, as it does for every client.
const lower = (id: string) => id.toLowerCase();

export const parts = z
  .array(z.string().min(1).max(100_000))
  .max(50)
  .optional()
  .describe("The later posts of a thread, in order, after text, for channels whose network makes threads.");

const value = z.union([z.string().max(4096), z.number().int(), z.boolean()]);
const listOf = <Value extends z.ZodType>(one: Value) =>
  z
    .array(
      z.strictObject({
        channel_id: z.uuid().describe("A channel id from list_channels."),
        values: z
          .record(z.string().min(1).max(64), one)
          .describe('The settings of that channel\'s network by name, such as {"sensitive": true}.'),
      }),
    )
    .max(20)
    .optional();

export const settings = listOf(value).describe(
  "Settings of single channels; validate_post names one a channel does not have.",
);

// A change to a saved post can also take a setting away, as a JSON merge patch does with null.
export const settingsChange = listOf(value.nullable()).describe(
  "Changes only the settings given, and null removes one; validate_post names one a channel does not have.",
);

export interface Threaded {
  readonly parts?: string[] | undefined;
  readonly settings?: z.infer<typeof settingsChange>;
}

export const settingsGivenTwice = (given: Threaded): boolean => {
  const named = (given.settings ?? []).map((one) => lower(one.channel_id));
  return new Set(named).size !== named.length;
};

export const settingsFit = [
  (given: Threaded & { readonly channel_ids: readonly string[] }) => {
    const listed = new Set(given.channel_ids.map(lower));
    const named = given.settings ?? [];
    return !settingsGivenTwice(given) && named.every((one) => listed.has(lower(one.channel_id)));
  },
  "Give each channel's settings once, and only for channels in channel_ids.",
] as const;

export const partsOf = (texts: readonly string[] | undefined) =>
  (texts ?? []).map((text) => ({ kind: "thread_reply", text }));

/** The given texts as the thread of a post; a first comment it has stays where it stands. */
export function threadOf(had: readonly { readonly kind?: unknown }[], texts: readonly string[]) {
  const thread: unknown[] = partsOf(texts);
  had.forEach((part, at) => {
    if (part.kind !== "first_comment") return;
    const last = at > 0 && at === had.length - 1;
    thread.splice(last ? thread.length : at, 0, part);
  });
  return thread;
}

export const valuesOf = (given: Threaded, channel: string) =>
  (given.settings ?? []).find((one) => lower(one.channel_id) === channel)?.values;

/** A variant's settings with the given ones over them; one given as null is gone. */
export function settingsWith(had: Record<string, unknown>, given: Threaded, channel: string) {
  const change = valuesOf(given, channel) ?? {};
  return Object.fromEntries(Object.entries({ ...had, ...change }).filter(([name]) => change[name] !== null));
}

/** What a repeat of a call has to match; nothing where the call gave neither. */
export const threadPrint = (given: Threaded): unknown[] =>
  given.parts === undefined && given.settings === undefined
    ? []
    : [given.parts ?? null, given.settings ?? null];
