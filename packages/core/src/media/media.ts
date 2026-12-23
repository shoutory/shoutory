export const IMAGE_EXTENSIONS = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
} as const;
export type ImageType = keyof typeof IMAGE_EXTENSIONS;
export const IMAGE_TYPES = Object.keys(IMAGE_EXTENSIONS) as readonly ImageType[];
export const isImageType = (mime: string): mime is ImageType => Object.hasOwn(IMAGE_EXTENSIONS, mime);

// The largest file sent in one request, and the largest image of any size: a bigger image never reaches a decoder.
export const MAX_UPLOAD_BYTES = 64 * 1024 * 1024;

// The type a sender claimed, in the one spelling the sniffed type is compared with.
export const claimedType = (mime: string | null): string => {
  const claimed = (mime ?? "").trim().toLowerCase();
  return claimed === "image/jpg" ? "image/jpeg" : claimed;
};

// Matroska files other than webm are not accepted.
export const VIDEO_TYPES = ["video/mp4", "video/quicktime", "video/webm"] as const;
export type VideoType = (typeof VIDEO_TYPES)[number];
export const isVideoType = (mime: string): mime is VideoType =>
  (VIDEO_TYPES as readonly string[]).includes(mime);

export const REJECT_REASONS = [
  "type_mismatch",
  "unsupported_type",
  "pixel_limit",
  "too_long",
  "corrupt",
  "timeout",
  // The image could not be processed after every retry: neither the image nor the clock is shown to be at fault.
  "processing_failed",
  "too_large",
  "too_many",
  "infected",
] as const;
export type RejectReason = (typeof REJECT_REASONS)[number];

export interface MediaFacts {
  readonly mime: string;
  readonly bytes: number;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly durationMs?: number | null | undefined;
  readonly count?: number;
  readonly animated?: boolean | undefined;
}

export interface MediaRules {
  readonly capabilities: readonly string[];
  readonly limits: Readonly<Record<string, { readonly value: number }>>;
  /** The only file types taken; absent means every type of a kind the capabilities name. */
  readonly mediaTypes?: readonly string[] | undefined;
  /** The types `animatedMaxBytes` covers; absent means every file that moves. */
  readonly animationTypes?: readonly string[] | undefined;
}

export type MediaFit = { readonly ok: true } | { readonly ok: false; readonly reason: RejectReason };

type Limits = MediaRules["limits"];

// Every GIF counts as moving; another type only when the file was seen to move.
const isAnimation = (facts: MediaFacts): boolean => facts.animated === true || facts.mime === "image/gif";

// The shape a still photo may have: its width and height together, and its long side against its short one.
function shapeRefused(
  { width = 0, height = 0 }: MediaFacts,
  { imageMaxSideSum, imageMaxRatio }: Limits,
): boolean {
  if (imageMaxSideSum && width + height > imageMaxSideSum.value) return true;
  return !!imageMaxRatio && Math.max(width, height) > Math.min(width, height) * imageMaxRatio.value;
}

type ImageRules = Pick<MediaRules, "limits" | "animationTypes">;

// A moving file of a type the network does not take as an animation goes as a photo, and is held to a photo's rules.
function imageRefusal(facts: MediaFacts, { limits, animationTypes }: ImageRules): RejectReason | undefined {
  const moving = isAnimation(facts) && (animationTypes?.includes(facts.mime) ?? true);
  const maxBytes = (moving ? limits.animatedMaxBytes : undefined) ?? limits.imageMaxBytes;
  const { width = 0, height = 0 } = facts;
  if (maxBytes && facts.bytes > maxBytes.value) return "too_large";
  if (limits.imageMaxPixels && width * height > limits.imageMaxPixels.value) return "pixel_limit";
  return !moving && shapeRefused(facts, limits) ? "pixel_limit" : undefined;
}

// A video of unknown length does not pass a length limit.
function videoRefusal(
  facts: MediaFacts,
  { videoMaxBytes, videoMaxDurationMs, videoMaxPixels }: Limits,
): RejectReason | undefined {
  if (videoMaxBytes && facts.bytes > videoMaxBytes.value) return "too_large";
  if (videoMaxDurationMs && (facts.durationMs ?? Number.POSITIVE_INFINITY) > videoMaxDurationMs.value)
    return "too_long";
  if (videoMaxPixels && (facts.width ?? 0) * (facts.height ?? 0) > videoMaxPixels.value) return "pixel_limit";
  return undefined;
}

export type ImageFit =
  /** `profile` names the smaller copy to make; absent, the image goes as it is. */
  { readonly ok: true; readonly profile?: string } | { readonly ok: false; readonly reason: RejectReason };

// The longest side whose copy is inside the pixel and side-sum limits, its short side rounded as a resize rounds it.
function fittedEdge(long: number, short: number, { imageMaxPixels, imageMaxSideSum }: Limits): number {
  const pixels = imageMaxPixels?.value ?? Number.POSITIVE_INFINITY;
  const sum = imageMaxSideSum?.value ?? Number.POSITIVE_INFINITY;
  const scale = Math.min(1, Math.sqrt(pixels / (long * short)), sum / (long + short));
  let edge = Math.floor(long * scale);
  while (edge > 0 && edge * Math.round((short * edge) / long) > pixels) edge -= 1;
  return edge;
}

/**
 * What an image a channel takes must become to be inside its limits. A moving picture is never re-encoded, and a shape
 * past the ratio limit cannot be reached by resizing; both are refused.
 */
export function imageFit(facts: MediaFacts, rules: ImageRules): ImageFit {
  const { limits } = rules;
  const reason = imageRefusal(facts, rules);
  if (reason === undefined) return { ok: true };
  const { width = 0, height = 0 } = facts;
  const long = Math.max(width, height);
  const short = Math.min(width, height);
  const ratio = limits.imageMaxRatio?.value ?? Number.POSITIVE_INFINITY;
  if (isAnimation(facts) || short <= 0 || long > short * ratio) return { ok: false, reason };
  const edge = fittedEdge(long, short, limits);
  const bytes = limits.imageMaxBytes?.value ?? facts.bytes;
  return edge > 0 ? { ok: true, profile: `fit-${bytes}-${edge}` } : { ok: false, reason };
}

/** What the picture of a link card may weigh where it is sent. */
export const CARD_IMAGE_RULES = { capabilities: ["image"], limits: { imageMaxBytes: { value: 1_000_000 } } };

/** The smaller copy the network receives instead of this file, if one is to be made. */
export function fitProfile(facts: MediaFacts, rules: ImageRules): string | undefined {
  const fit = isImageType(facts.mime) ? imageFit(facts, rules) : undefined;
  return fit?.ok ? fit.profile : undefined;
}

/** The width and height of the copy a profile names; its longest side is the profile's edge at most. */
export function fittedSize(width: number, height: number, profile: string) {
  const edge = Number(profile.split("-")[2]);
  const scale = Math.min(1, edge / Math.max(width, height));
  return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

/** The facts of what the network receives: of the smaller copy where one is made, else the file's own. */
export function asSent<T extends MediaFacts>(facts: T, rules: ImageRules): T {
  const profile = fitProfile(facts, rules);
  if (profile === undefined) return facts;
  const size = fittedSize(facts.width ?? 0, facts.height ?? 0, profile);
  return { ...facts, ...size, bytes: Math.min(facts.bytes, Number(profile.split("-")[1])) };
}

/** The first limit the files of one post break together, and what was asked of it. */
export function mediaSetExcess(
  files: readonly MediaFacts[],
  { limits }: Pick<MediaRules, "limits">,
): { readonly limit: number; readonly actual: number; readonly heavy?: true } | undefined {
  const videos = files.filter((file) => isVideoType(file.mime)).length;
  const asked = [
    [limits.mediaMaxCount, files.length],
    [limits.videoMaxCount, videos],
    [videos > 0 ? limits.mediaMaxCountWithVideo : undefined, files.length],
    [files.some(isAnimation) ? limits.mediaMaxCountWithAnimation : undefined, files.length],
  ] as const;
  for (const [limit, actual] of asked) {
    if (limit && actual > limit.value) return { limit: limit.value, actual };
  }
  const most = limits.requestMaxBytes?.value;
  const bytes = files.reduce((sum, file) => sum + file.bytes, 0);
  return most && bytes > most ? { limit: most, actual: bytes, heavy: true } : undefined;
}

/** A description past the network's limit. A limit of 0 means none is carried, so any is accepted and not sent. */
export function altExcess(
  alt: string | null | undefined,
  { limits }: Pick<MediaRules, "limits">,
): { readonly limit: number; readonly actual: number } | undefined {
  const limit = limits.altTextLength?.value;
  const actual = [...(alt ?? "")].length;
  return limit && actual > limit ? { limit, actual } : undefined;
}

// A limit the manifest does not name is no limit.
export function mediaFits(facts: MediaFacts, rules: MediaRules): MediaFit {
  const kind = isImageType(facts.mime) ? "image" : isVideoType(facts.mime) ? "video" : undefined;
  const taken = rules.mediaTypes?.includes(facts.mime) ?? true;
  if (kind === undefined || !taken || !rules.capabilities.includes(kind))
    return { ok: false, reason: "unsupported_type" };
  const reason = kind === "image" ? imageRefusal(facts, rules) : videoRefusal(facts, rules.limits);
  if (reason) return { ok: false, reason };
  const { mediaMaxCount } = rules.limits;
  if (mediaMaxCount && (facts.count ?? 1) > mediaMaxCount.value) return { ok: false, reason: "too_many" };
  return { ok: true };
}
