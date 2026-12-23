// It imports only sharp and node:*, and uses only syntax Node can run by stripping the types, so the same file runs
// from source and, compiled, from dist.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";

// Decoding is bounded by pixels, not bytes: a few dozen bytes can declare billions of pixels. 8K is 33 MP; a 100 MP PNG
// decodes to about 400 MB. The pixel limit is also what bounds libvips' memory, which the parent's heap flag does not.
const MAX_PIXELS = 50_000_000;
const THUMB_WIDTH = 320;
// The copy a provider receives is re-encoded, so it is kept closer to the original than sharp's default of 80; PNG and
// GIF stay lossless.
const STRIPPED_QUALITY = 90;
const EXTENSIONS: Record<string, string> = { jpeg: "jpg", png: "png", gif: "gif", webp: "webp" };
const MIMES: Record<string, string> = {
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
};

// The share of the longest side and the quality of each try at a byte limit, tried in order until one is inside it.
// PNG is lossless, so only the side shrinks.
const LOSSY_STEPS = [
  [1, 90],
  [1, 80],
  [1, 70],
  [0.75, 70],
  [0.5, 70],
  [0.35, 70],
] as const;
const LOSSLESS_STEPS = [[1], [0.75], [0.5], [0.35]] as const;

// Only the reason leaves this process: sharp's own text can carry paths, and nothing of the image is printed.
const reasonOf = (error: unknown): string =>
  error instanceof Error && error.message.includes("exceeds pixel limit") ? "pixel_limit" : "corrupt";

// Opened as an animation, sharp counts the pixels of every frame against the limit (probed on 0.35.5), so a long
// animation of small frames is refused like one huge image.
const open = (inputPath: string, animated: boolean) =>
  sharp(inputPath, { limitInputPixels: MAX_PIXELS, animated });

// A smaller copy in the format of the source, so transparency stays. A moving picture is never re-encoded, and a copy
// that no step brings inside the limit is not written at all.
async function fit(inputPath: string, outputDir: string, maxBytes: number, maxEdge: number) {
  const source = await open(inputPath, true).metadata();
  const format = source.format;
  if (!Object.hasOwn(EXTENSIONS, format)) return { ok: false, reason: "unsupported_type" };
  if (format === "gif" || (source.pages ?? 1) > 1) return { ok: false, reason: "too_large" };
  for (const [share, quality] of format === "png" ? LOSSLESS_STEPS : LOSSY_STEPS) {
    const side = Math.max(1, Math.floor(maxEdge * share));
    const { data, info } = await open(inputPath, false)
      .rotate()
      .resize({ width: side, height: side, fit: "inside", withoutEnlargement: true })
      // The default WebP effort takes about three times as long for a file of the same size, and a lower one than 2
      // fails to encode very large noisy images.
      .toFormat(format as "jpeg", {
        ...(quality === undefined ? {} : { quality }),
        ...(format === "webp" ? { effort: 2 } : {}),
      })
      .toBuffer({ resolveWithObject: true });
    if (data.length > maxBytes) continue;
    await writeFile(join(outputDir, `fit.${EXTENSIONS[format]}`), data);
    return { ok: true, width: info.width, height: info.height, frames: 1, mime: MIMES[format] };
  }
  return { ok: false, reason: "too_large" };
}

async function strip(inputPath: string, outputDir: string) {
  const format = (await open(inputPath, true).metadata()).format ?? "";
  if (!Object.hasOwn(EXTENSIONS, format)) return { ok: false, reason: "unsupported_type" };
  // sharp writes no metadata (EXIF, GPS, XMP, IPTC, ICC) unless asked, so the outputs carry none
  // (https://sharp.pixelplumbing.com/api-output/, read 2026-11-25).
  const strippedPath = join(outputDir, `stripped.${EXTENSIONS[format]}`);
  const stripped = await open(inputPath, format === "gif" || format === "webp")
    .rotate()
    .toFormat(format as "jpeg", format === "jpeg" || format === "webp" ? { quality: STRIPPED_QUALITY } : {})
    .toFile(strippedPath);
  const thumbPath = join(outputDir, "thumb.webp");
  await open(inputPath, false)
    .rotate()
    .resize({ width: THUMB_WIDTH, withoutEnlargement: true })
    .webp()
    .toFile(thumbPath);
  return {
    ok: true,
    width: stripped.width,
    // The height of one frame: an animation is read as one tall image of its frames.
    height: stripped.pageHeight ?? stripped.height,
    // Read from the copy that was written: a picture that moved only in its source is a still one here.
    frames: (await open(strippedPath, true).metadata()).pages ?? 1,
    mime: MIMES[format],
  };
}

sharp.cache(false);
sharp.concurrency(1);
// With a byte limit and a longest side the run makes the fitted copy; without them, the two copies of every upload.
const [inputPath = "", outputDir = "", maxBytes, maxEdge] = process.argv.slice(2);
const run =
  maxBytes === undefined
    ? strip(inputPath, outputDir)
    : fit(inputPath, outputDir, Number(maxBytes), Number(maxEdge));
const answer = await run.catch((error: unknown) => ({ ok: false, reason: reasonOf(error) }));
process.stdout.write(JSON.stringify(answer));
