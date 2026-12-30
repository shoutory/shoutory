// What a call may cost before it is made, and what it cost after. A credit is a millionth of a US dollar at list
// price; a weight is the credits of 1,000 tokens.

/** The most tokens an answer of a purpose may take; a model that takes fewer bounds it further. */
const PURPOSE_OUTPUT_LIMIT = 4_000;
/** For what a provider adds around the two texts it is sent. */
const ENVELOPE_ALLOWANCE = 256;
const MOST_REPORTED_TOKENS = 10_000_000;

export interface ModelProfile {
  /** `null` is the profile of a model that has none of its own. */
  readonly model: string | null;
  readonly inputWeight: number;
  readonly outputWeight: number;
  readonly maxOutputTokens: number;
}

export interface CallEstimate {
  /** A bound, never a count: no token is shorter than a byte. */
  readonly inputTokens: number;
  readonly maxOutputTokens: number;
  readonly reserve: number;
  readonly unknownModel: boolean;
}

export const creditsFor = (profile: ModelProfile, inputTokens: number, outputTokens: number): number =>
  Math.ceil((inputTokens * profile.inputWeight + outputTokens * profile.outputWeight) / 1_000);

export function estimateCall(
  profile: ModelProfile,
  envelope: { readonly instruction: string; readonly body: string },
): CallEstimate {
  const bytes = new TextEncoder().encode(envelope.instruction + envelope.body).length;
  const inputTokens = bytes + ENVELOPE_ALLOWANCE;
  const maxOutputTokens = Math.min(PURPOSE_OUTPUT_LIMIT, profile.maxOutputTokens);
  return {
    inputTokens,
    maxOutputTokens,
    reserve: creditsFor(profile, inputTokens, maxOutputTokens),
    unknownModel: profile.model === null,
  };
}

/** A provider's count is not trusted: anything but a whole number in range is "not reported". */
export function reportedTokens(count: number | null): number | null {
  const taken = count !== null && Number.isInteger(count) && count >= 0 && count <= MOST_REPORTED_TOKENS;
  return taken ? count : null;
}
