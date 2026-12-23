import { validatePostRequest } from "@shoutory/core/posts/validate";
import {
  type AccountAccess,
  type AdapterContext,
  type CommitInput,
  factsOf,
  type MediaItem,
  type ProviderAdapter,
} from "../adapter.js";
import type { Manifest } from "../manifest/manifest.js";
import type { ProviderResult } from "../result.js";

export interface LimitPost {
  readonly text: string;
  /** One reply part; the adapter is asked to send it, and validation sees it under the post. */
  readonly part?: string;
  readonly settings?: Readonly<Record<string, string>>;
  readonly media?: readonly MediaItem[];
}

interface Verdicts {
  readonly validation: "accepted" | "refused";
  /** `refused`: a permanent refusal and nothing written; `sent`: a write reached the provider and it answered ok. */
  readonly adapter: "sent" | "refused" | "failed";
}

interface Subject {
  readonly manifest: Manifest;
  readonly adapter: ProviderAdapter;
  readonly context: AdapterContext;
  readonly account: AccountAccess;
}

type Variant = Parameters<typeof validatePostRequest>[0][number];

const CHANNEL = "11111111-1111-4111-8111-111111111111";
const mediaId = (position: number) => `22222222-2222-4222-8222-${String(position).padStart(12, "0")}`;

function validationOf(manifest: Manifest, post: LimitPost): Verdicts["validation"] {
  const media = post.media ?? [];
  const variant: Variant = {
    channel_id: CHANNEL,
    locale: null,
    post_type: media.length === 0 ? "text" : "image",
    text: post.text,
    parts: post.part === undefined ? [] : [{ kind: "thread_reply", text: post.part }],
    settings: { ...post.settings },
    media: media.map((one, at) => ({ media_id: mediaId(at), alt_text: one.altText, crop: null })),
  };
  // A file that states no size stands for one inside every shape limit.
  const ready = new Map(
    media.map((one, at) => [
      mediaId(at),
      { ...factsOf(one), width: one.width ?? 100, height: one.height ?? 100 },
    ]),
  );
  return validatePostRequest([variant], new Map([[CHANNEL, manifest]]), ready).valid ? "accepted" : "refused";
}

// The steps the worker runs for one message: a prepare per file, then the commit.
async function send(subject: Subject, context: AdapterContext, post: LimitPost): Promise<ProviderResult> {
  const uploaded: string[] = [];
  const input = (): CommitInput => ({
    idempotencyKey: "limit-post-1",
    text: post.part ?? post.text,
    account: subject.account,
    ...(post.settings === undefined ? {} : { settings: post.settings }),
    ...(post.part === undefined ? {} : { replyToExternalId: "100" }),
    ...(uploaded.length === 0 ? {} : { mediaIds: [...uploaded] }),
  });
  for (let step = 0; step < (post.media?.length ?? 0); step += 1) {
    const prepared = await subject.adapter.prepare(context, input());
    if (!prepared.ok) return prepared;
    if (prepared.upload) uploaded.push(prepared.upload.mediaId);
  }
  return subject.adapter.commit(context, input());
}

async function adapterVerdict(subject: Subject, post: LimitPost): Promise<Verdicts["adapter"]> {
  let writes = 0;
  const media = post.part === undefined ? (post.media ?? []) : [];
  const context: AdapterContext = {
    ...subject.context,
    fetch: (input, init) => {
      if ((init?.method ?? "GET") !== "GET") writes += 1;
      return subject.context.fetch(input, init);
    },
    ...(media.length === 0
      ? {}
      : {
          media: {
            items: media,
            read: async (at) => ({
              bytes: new Uint8Array(media[at]?.size ?? 0),
              altText: media[at]?.altText ?? null,
            }),
          },
        }),
  };
  const result = await send(subject, context, { ...post, media });
  if (result.ok && writes > 0) return "sent";
  return !result.ok && result.errorClass === "permanent" && writes === 0 ? "refused" : "failed";
}

/** What validation and the adapter each say of one post, under the same manifest. */
export async function limitVerdicts(subject: Subject, post: LimitPost): Promise<Verdicts> {
  return {
    validation: validationOf(subject.manifest, post),
    adapter: await adapterVerdict(subject, post),
  };
}
