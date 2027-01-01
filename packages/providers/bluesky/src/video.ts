import type { AdapterContext } from "@shoutory/provider-sdk/adapter";
import { errorResult, type ProviderResult } from "@shoutory/provider-sdk/result";
import { z } from "zod";
import { call, errorName, NO_EFFECT, Refusal, type Reply, refused, textToJson, unusable } from "./http.js";
import { type Access, blobRef, xrpc } from "./pds.js";

// The video service (app.bsky.video lexicons and https://github.com/bluesky-social/bsky-docs docs/tutorials/video.mdx,
// read 2026-12-23) takes a token the PDS issues for one service and one method, not the account's own. Its calls make no
// post, so a lost answer is safe to repeat.
const SERVICE = "https://video.bsky.app";
const SERVICE_DID = "did:web:video.bsky.app";
const UPLOAD_TOKEN_SECONDS = 30 * 60;
const CHECK_SECONDS = 10;
// The service states no time when a used-up daily quota opens again.
const QUOTA_WAIT_MS = 3_600_000;
// A 401 is also how a used-up quota is answered; these codes are a sign-in fault, matched by their beginning as the
// official app does (bluesky-social/social-app, src/lib/media/video/upload.shared.ts, read 2026-12-23).
const SIGN_IN_CODES = ["invalid_token", "missing_identity", "missing_token"];
const FINAL_FAILURES = new Set([
  "validation_failure",
  "encoding_failure",
  "pds_upload_unsupported_blob_size",
]);

const job = z.object({
  jobId: z.string().min(1).max(256),
  state: z.string().max(64).optional(),
  blob: blobRef.optional(),
  failureCode: z.string().max(64).optional(),
});
type Job = z.infer<typeof job>;
// The lexicon wraps the job in `jobStatus`; the upload of the tutorial and a refusal give it bare.
const jobAnswer = z.union([z.object({ jobStatus: job }).transform((answer) => answer.jobStatus), job]);
const limitsAnswer = z.object({ canUpload: z.boolean() });
const tokenAnswer = z.object({ token: z.string().min(1).max(4096) });
const storedJob = z.object({ jobId: z.string().min(1).max(256) });

/** The job a stored media id names, or nothing when the id is not a video's. */
export const jobIdOf = (mediaId: string): string | undefined =>
  storedJob.safeParse(textToJson(mediaId)).data?.jobId;

const quotaUsed = (): ProviderResult => ({
  ...errorResult({
    ...NO_EFFECT,
    errorClass: "rate_limited",
    retryAfterMs: QUOTA_WAIT_MS,
    providerCode: "video_quota",
  }),
  postOnlyWait: true,
});

// What the service writes in an error is not passed on: an answer may repeat the token it was sent.
function serviceFailure(reply: Extract<Reply, { readonly ok: false }>): ProviderResult {
  const name = errorName(reply.json);
  const signIn = SIGN_IN_CODES.find((code) => name?.startsWith(code));
  const full = limitsAnswer.safeParse(reply.json).data?.canUpload === false;
  if (reply.status === 401 && name !== undefined && signIn === undefined && full) return quotaUsed();
  const { providerCode: _, ...result } = reply.result;
  return signIn === undefined ? result : { ...result, providerCode: signIn };
}

/** A token the PDS signs for one call of another service; a refusal or an unusable answer is thrown as its result. */
export async function serviceToken(
  context: AdapterContext,
  access: Access,
  query: Record<string, string>,
): Promise<{ readonly authorization: string }> {
  const init = { method: "GET" as const, query };
  const reply = await xrpc(context, access, "com.atproto.server.getServiceAuth", init, false);
  if (!reply.ok) throw new Refusal(reply.result);
  const answer = tokenAnswer.safeParse(reply.json);
  if (!answer.success) throw new Refusal(unusable());
  return { authorization: `Bearer ${answer.data.token}` };
}

function videoCall(
  context: AdapterContext,
  method: string,
  query: Record<string, string>,
  init: RequestInit,
) {
  const url = `${SERVICE}/xrpc/app.bsky.video.${method}?${new URLSearchParams(query)}`;
  return call(context.now, () => context.fetch(url, init));
}

const failedJob = ({ failureCode = "" }: Job): ProviderResult =>
  FINAL_FAILURES.has(failureCode)
    ? refused(failureCode)
    : errorResult({ ...NO_EFFECT, errorClass: "retryable_before_send" });

// A job that holds a blob is done whatever state it names: a file sent before answers with the earlier one.
function uploaded(found: Job): ProviderResult {
  if (found.blob === undefined && found.state === "JOB_STATE_FAILED") return failedJob(found);
  const processing = found.blob === undefined ? { processing: { checkInSeconds: CHECK_SECONDS } } : {};
  return {
    ok: true,
    ...NO_EFFECT,
    upload: { mediaId: JSON.stringify({ jobId: found.jobId }), ...processing },
  };
}

/** What a token for the video service's own limits is asked with. */
export const LIMITS_TOKEN = { aud: SERVICE_DID, lxm: "app.bsky.video.getUploadLimits" };

async function checkQuota(context: AdapterContext, access: Access): Promise<ProviderResult | undefined> {
  const headers = await serviceToken(context, access, LIMITS_TOKEN);
  const reply = await videoCall(context, "getUploadLimits", {}, { method: "GET", headers });
  if (!reply.ok) return serviceFailure(reply);
  const limits = limitsAnswer.safeParse(reply.json);
  if (!limits.success) return unusable();
  return limits.data.canUpload ? undefined : quotaUsed();
}

export async function uploadVideo(
  context: AdapterContext,
  access: Access,
  bytes: Uint8Array,
): Promise<ProviderResult> {
  const full = await checkQuota(context, access);
  if (full !== undefined) return full;
  // This token is for the PDS, where the service stores the finished video.
  const token = await serviceToken(context, access, {
    aud: `did:web:${access.host}`,
    lxm: "com.atproto.repo.uploadBlob",
    exp: String(Math.floor(context.now().getTime() / 1000) + UPLOAD_TOKEN_SECONDS),
  });
  const headers = { ...token, "content-type": "video/mp4" };
  const query = { did: access.did, name: "video.mp4" };
  const reply = await videoCall(context, "uploadVideo", query, { method: "POST", headers, body: bytes });
  const found = reply.ok || reply.status === 409 ? jobAnswer.safeParse(reply.json).data : undefined;
  if (found !== undefined) return uploaded(found);
  return reply.ok ? unusable() : serviceFailure(reply);
}

// The job as the service holds it now; a failure to read it is thrown as the call's result.
async function readJob(context: AdapterContext, jobId: string): Promise<Job> {
  const reply = await videoCall(context, "getJobStatus", { jobId }, { method: "GET" });
  const found = jobAnswer.safeParse(reply.json).data;
  // An `already_exists` refusal still carries the finished video.
  if (found !== undefined && (reply.ok || found.blob !== undefined)) return found;
  throw new Refusal(reply.ok ? unusable() : serviceFailure(reply));
}

export async function pollVideos(
  context: AdapterContext,
  jobIds: readonly string[],
): Promise<ProviderResult> {
  for (const jobId of jobIds) {
    const found = await readJob(context, jobId);
    if (found.blob !== undefined) continue;
    const failed = found.state === "JOB_STATE_FAILED";
    if (failed && FINAL_FAILURES.has(found.failureCode ?? "")) return failedJob(found);
    const mediaPoll = failed ? { resend: true } : { checkInSeconds: CHECK_SECONDS };
    return { ok: true, ...NO_EFFECT, mediaPoll: { ready: false, ...mediaPoll } };
  }
  return { ok: true, ...NO_EFFECT, mediaPoll: { ready: true } };
}

/** The finished video's blob, read again right before the post is made. */
export async function videoBlob(context: AdapterContext, jobId: string): Promise<z.infer<typeof blobRef>> {
  const found = await readJob(context, jobId);
  if (found.blob !== undefined) return found.blob;
  const waiting = errorResult({ ...NO_EFFECT, errorClass: "retryable_before_send" });
  throw new Refusal(found.state === "JOB_STATE_FAILED" ? failedJob(found) : waiting);
}
