// What a check of one post says, asked of the REST route and of the validate_post tool: both take these rows.
export interface ValidateCase {
  readonly name: string;
  readonly text: string;
  readonly parts?: readonly string[];
  readonly settings?: Record<string, unknown>;
  /** Each issue as its code, its field and, for a later part of a thread, that part's place. */
  readonly issues: readonly (readonly (string | number)[])[];
  /** The counted length of each counted text, in the order of the answer. */
  readonly lengths: readonly number[];
}

export const VALIDATE_CASES: readonly ValidateCase[] = [
  { name: "a fine text", text: "hello", issues: [], lengths: [5] },
  { name: "an over-limit text", text: "x".repeat(501), issues: [["too_long", "text"]], lengths: [501] },
  {
    name: "an emoji text over the limit",
    text: "😀".repeat(501),
    issues: [["too_long", "text"]],
    lengths: [501],
  },
  {
    name: "a variable left in the text",
    text: "hi {{name}}",
    issues: [["variable_unresolved", "text"]],
    lengths: [11],
  },
  {
    name: "a part that is too long",
    text: "hello",
    parts: ["x".repeat(600)],
    issues: [["too_long", "parts", 0]],
    lengths: [5, 600],
  },
  {
    name: "a setting the channel does not take",
    text: "hello",
    settings: { sensitive: "yes" },
    issues: [["settings_type", "settings.sensitive"]],
    lengths: [5],
  },
];

interface Judged {
  readonly valid?: unknown;
  readonly channels?: unknown;
}
type Channel = {
  channel_id: string;
  valid: boolean;
  issues: { code: string; field: string; part_index?: number }[];
  counts: { counted_length: number }[];
};

// The part of an answer both doors must say the same way.
export const verdictSaid = (answer: Judged) => ({
  valid: answer.valid,
  channels: (answer.channels as Channel[]).map((channel) => ({
    channel_id: channel.channel_id,
    valid: channel.valid,
    issues: channel.issues.map((one) =>
      one.part_index === undefined ? [one.code, one.field] : [one.code, one.field, one.part_index],
    ),
    lengths: channel.counts.map((count) => count.counted_length),
  })),
});

export const expectedOf = (row: ValidateCase, channel: string) => ({
  valid: row.issues.length === 0,
  channels: [
    { channel_id: channel, valid: row.issues.length === 0, issues: row.issues, lengths: row.lengths },
  ],
});

export const restDraft = <V extends object>(row: ValidateCase, variant: V) => ({
  draft: {
    variants: [
      {
        ...variant,
        parts: (row.parts ?? []).map((text) => ({ kind: "thread_reply", text })),
        settings: row.settings ?? {},
      },
    ],
  },
});
