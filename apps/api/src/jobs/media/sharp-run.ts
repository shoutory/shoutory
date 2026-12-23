import { spawn } from "node:child_process";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { IMAGE_EXTENSIONS, type ImageType, isImageType, type RejectReason } from "@shoutory/core/media";

// The child has the server's memory and secrets nowhere in reach: it starts with an empty environment and is killed at
// its time limit.

const TIME_LIMIT_MS = 30_000;
// A fitted copy encodes a large image several times over.
const FIT_TIME_LIMIT_MS = 120_000;
// The JS heap of the child only; the pixel limit in the child is what bounds the native memory of libvips.
const HEAP_FLAG = "--max-old-space-size=512";
const MAX_ANSWER_BYTES = 4096;
// The same file runs from source (Node strips the types) and, compiled, from dist.
const CHILD = fileURLToPath(
  new URL(`./sharp-child${import.meta.url.endsWith(".ts") ? ".ts" : ".js"}`, import.meta.url),
);

export type SharpResult =
  | {
      readonly ok: true;
      readonly width: number;
      readonly height: number;
      /** How many frames the stripped copy holds. */
      readonly frames: number;
      readonly mime: ImageType;
      readonly files: { readonly stripped: string; readonly thumb: string };
    }
  | { readonly ok: false; readonly reason: RejectReason };

export type FitResult =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: RejectReason };

interface FitOptions extends Options {
  readonly maxBytes: number;
  readonly maxEdge: number;
}

interface Options {
  readonly inputPath: string;
  readonly outputDir: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

interface Refused {
  readonly ok: false;
  readonly reason: RejectReason;
}

const refusal = (reason: RejectReason): Refused => ({ ok: false, reason });

/** The child ran out of time or crashed, which says nothing about the image. */
export class ImageChildError extends Error {}

const CHILD_REASONS = ["pixel_limit", "corrupt", "unsupported_type", "too_large"] as const;

interface Written {
  readonly ok: true;
  readonly width: number;
  readonly height: number;
  readonly frames: number;
  readonly mime: ImageType;
}

// The paths of what was written are never read from the child's answer: the parent builds them, so a child led astray
// by an image cannot point the parent at another file.
function parse(text: string): Written | Refused | undefined {
  let answer: Record<string, unknown>;
  try {
    answer = JSON.parse(text) as Record<string, unknown>;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  const reason = CHILD_REASONS.find((known) => known === answer.reason);
  if (answer.ok === false && reason !== undefined) return refusal(reason);
  const { width, height, frames, mime } = answer as Record<"width" | "height" | "frames", number> & {
    mime: string;
  };
  if (answer.ok !== true || !isImageType(mime)) return undefined;
  if (!(width > 0) || !(height > 0) || !(frames > 0)) return undefined;
  return { ok: true, width, height, frames, mime };
}

export async function runSharpChild(options: Options): Promise<SharpResult> {
  const answer = await runChild(options, []);
  if (!answer.ok) return answer;
  const files = {
    stripped: join(options.outputDir, `stripped.${IMAGE_EXTENSIONS[answer.mime]}`),
    thumb: join(options.outputDir, "thumb.webp"),
  };
  return { ...answer, files };
}

/** A copy no longer than `maxEdge` and no larger than `maxBytes`, in the format of the source. */
export async function runFitChild(options: FitOptions): Promise<FitResult> {
  const limited = { ...options, timeoutMs: options.timeoutMs ?? FIT_TIME_LIMIT_MS };
  const answer = await runChild(limited, [String(options.maxBytes), String(options.maxEdge)]);
  // A busy computer says nothing about the image: throwing leaves the copy to be made by a later try.
  if (!answer.ok && answer.reason === "timeout") throw new ImageChildError("the image child ran out of time");
  if (!answer.ok) return answer;
  return { ok: true, path: join(options.outputDir, `fit.${IMAGE_EXTENSIONS[answer.mime]}`) };
}

async function runChild(options: Options, extra: readonly string[]): Promise<Written | Refused> {
  const argv = [HEAP_FLAG, CHILD, options.inputPath, options.outputDir, ...extra];
  const child = spawn(process.execPath, argv, {
    env: {},
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
    ...(options.signal ? { signal: options.signal, killSignal: "SIGKILL" as const } : {}),
  });
  let out = "";
  child.stdout.on("data", (data: Buffer) => {
    if (out.length < MAX_ANSWER_BYTES) out += data.toString("utf8");
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, options.timeoutMs ?? TIME_LIMIT_MS);
  const closed = await new Promise<number | null>((done) => {
    child.once("close", done);
    // A child that started is awaited to its `close`, an aborted one too: it is gone when this answers.
    child.once("error", () => child.pid === undefined && done(null));
  });
  clearTimeout(timer);
  // The child answers and exits 0 for every image it judged. An exit that is not 0, a kill by a signal (the memory
  // killer's, say) or an answer that does not parse is a crash of ours, not a corrupt image: it throws, and the asset
  // stays as it was for a retry. Only the time limit, which the parent enforces, is a reason.
  const answer = parse(out);
  const crashed = !timedOut && (closed !== 0 || answer === undefined);
  if (crashed || timedOut) await clear(options.outputDir);
  if (crashed) throw new ImageChildError("the image child crashed");
  return timedOut || answer === undefined ? refusal("timeout") : answer;
}

async function clear(dir: string): Promise<void> {
  for (const name of await readdir(dir)) await rm(join(dir, name), { force: true });
}
