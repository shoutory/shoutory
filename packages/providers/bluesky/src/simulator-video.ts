import type { Handler, SimReply } from "@shoutory/testkit/simulator/server";

// The PDS's service token and the video service as one simulator: a video is processed the moment it arrives.
const SERVICE_TOKEN = "svc-token-1";

/** The blobs a record may name, by CID. */
type Blobs = Map<string, number>;

const authorized = (headers: Readonly<Record<string, string>>): boolean =>
  headers.authorization === `Bearer ${SERVICE_TOKEN}`;

const refusedCall: SimReply = { status: 401, body: { error: "invalid_token" } };

export function videoRoutes(
  blobs: Blobs,
  guard: (request: Parameters<Handler>[0]) => SimReply | undefined,
): Record<string, Handler> {
  const jobs = new Map<string, unknown>();
  const upload: Handler = (request) => {
    if (!authorized(request.headers)) return refusedCall;
    if (request.headers["content-type"] !== "video/mp4" || request.body.length === 0)
      return { status: 400, body: { error: "InvalidRequest" } };
    const jobId = `job-${jobs.size + 1}`;
    const blob = {
      $type: "blob",
      ref: { $link: `bafyvideo${jobs.size + 1}` },
      mimeType: "video/mp4",
      size: request.body.length,
    };
    const job = { jobId, did: request.query.get("did"), state: "JOB_STATE_COMPLETED", blob };
    jobs.set(jobId, job);
    blobs.set(blob.ref.$link, blob.size);
    return { status: 200, body: { jobStatus: job } };
  };
  return {
    "GET /xrpc/com.atproto.server.getServiceAuth": (request) =>
      guard(request) ?? { status: 200, body: { token: SERVICE_TOKEN } },
    "GET /xrpc/app.bsky.video.getUploadLimits": (request) =>
      authorized(request.headers) ? { status: 200, body: { canUpload: true } } : refusedCall,
    "POST /xrpc/app.bsky.video.uploadVideo": upload,
    "GET /xrpc/app.bsky.video.getJobStatus": (request) => {
      const job = jobs.get(request.query.get("jobId") ?? "");
      return job === undefined
        ? { status: 400, body: { error: "InvalidRequest" } }
        : { status: 200, body: { jobStatus: job } };
    },
  };
}
