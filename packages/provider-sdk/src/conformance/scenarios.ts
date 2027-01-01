import type { AccountAccess, CommitInput, MediaReader } from "../adapter.js";
import type { ProviderResult } from "../result.js";
import type { Scenario, ScenarioContext } from "./run.js";

export const POST_KEY = "post";
/** The ids of posts a run should clean up, spaces between them. */
export const CLEANUP_KEY = "cleanup";

export function keepForCleanup(scenario: ScenarioContext, id: string | undefined): void {
  if (id !== undefined)
    scenario.state.set(CLEANUP_KEY, `${scenario.state.get(CLEANUP_KEY) ?? ""} ${id}`.trim());
}

export interface StandardOptions {
  /** The image limit of the manifest, when the provider takes images: an upload one byte above it is tried. */
  readonly image?: { readonly mime: string; readonly maxBytes: number };
}

export const commitOf = (
  scenario: ScenarioContext,
  text: string,
  key: string,
  account: AccountAccess = scenario.account,
): CommitInput => ({ idempotencyKey: key, text, account, settings: scenario.settings });

export function requireOk(result: ProviderResult, what: string): string {
  if (!result.ok || result.externalId === undefined) throw new Error(`${what} did not answer a post`);
  return result.externalId;
}

const reasonOf = (result: ProviderResult) => result.providerCode ?? result.errorClass;

/**
 * A delete the provider did not take is its answer, and the person is told which post is still on the account.
 * Answers whether the post is gone.
 */
export async function deletePost(scenario: ScenarioContext, externalId: string): Promise<boolean> {
  const post = { externalId, account: scenario.account };
  const result = await scenario.adapter.delete(scenario.context, post);
  if (result.ok) return true;
  const still = result.effect === "possible" ? "may still be there" : "is still there";
  scenario.notify(`the post ${externalId} ${still}: the delete was refused or lost (${reasonOf(result)})`);
  return false;
}

/**
 * Deletes the posts whose ids are under `key`, spaces between them; an id leaves once its post is gone. A full run goes
 * on past one that stays, and a run of named steps stops there.
 */
export async function deletePosts(scenario: ScenarioContext, key: string): Promise<void> {
  const left = new Set((scenario.state.get(key) ?? "").split(" ").filter(Boolean));
  for (const externalId of left) {
    if (await deletePost(scenario, externalId)) {
      left.delete(externalId);
      if (left.size === 0) scenario.state.delete(key);
      else scenario.state.set(key, [...left].join(" "));
    } else if (scenario.named) throw new Error("stopped at a delete that was not taken");
  }
}

/** What a call came back as, and the status where the network answered: nothing of its words. */
interface CameBackAs {
  readonly errorClass?: string | undefined;
  readonly httpStatus?: number | undefined;
}
export const classAndStatus = ({ errorClass, httpStatus }: CameBackAs) =>
  httpStatus === undefined ? `${errorClass}` : `${errorClass}, status ${httpStatus}`;

export const lostSend = (why?: CameBackAs) =>
  new Error(
    "the answer was lost, so a post with no known id may be on the account: look there" +
      (why === undefined ? "" : ` (${classAndStatus(why)})`),
  );

/**
 * The answer of a send. A lost one may have left a post whose id nobody has, and one that never left asked nothing:
 * both stop the run.
 */
export function answered(result: ProviderResult): ProviderResult {
  if (result.effect === "possible") throw lostSend(result);
  if (!result.ok && result.httpStatus === undefined)
    throw new Error(`the send never left (${reasonOf(result)})`);
  return result;
}

export const tellRefused = (scenario: ScenarioContext, id: string, result: ProviderResult) =>
  scenario.notify(`${id}: the send was refused (${reasonOf(result)}), so this post will be missing`);

/** The id of the post a send made. A refused send is recorded, and the person is told what will be missing. */
export function sentPost(scenario: ScenarioContext, id: string, result: ProviderResult): string | undefined {
  if (!answered(result).ok) tellRefused(scenario, id, result);
  return result.externalId;
}

/** An edit that was not taken leaves a post with a known id, so the person is told and the run goes on. */
export function editedPost(scenario: ScenarioContext, id: string, result: ProviderResult | undefined): void {
  if (result === undefined || result.ok) return;
  scenario.notify(
    `${id}: the edit was refused or lost (${reasonOf(result)}), so the post may keep its old text`,
  );
}

export function images(mime: string, count: number, bytes: number): MediaReader {
  const data = new Uint8Array(bytes);
  return {
    items: Array.from({ length: count }, () => ({ mime, size: bytes, altText: "conformance run" })),
    read: async () => ({ bytes: data, altText: "conformance run" }),
  };
}

const remote = (scenario: ScenarioContext) => ({
  externalId: scenario.state.get(POST_KEY) ?? "",
  account: scenario.account,
});

const refusedCredential: Scenario = {
  id: "refused-credential",
  title: "a write with a credential the provider no longer takes",
  phase: 1,
  async run(scenario) {
    const commit = commitOf(
      scenario,
      "Conformance run: refused.",
      "conformance-refused-1",
      scenario.badAccount,
    );
    const result = answered(await scenario.adapter.commit(scenario.context, commit));
    if (result.ok) {
      keepForCleanup(scenario, result.externalId);
      scenario.notify(
        `refused-credential: the send was accepted, so the post ${result.externalId ?? "(no id)"} is on the account`,
      );
    }
  },
};

// The six rows every provider plays: publish, read back, delete, delete again, a refused credential and an oversize upload.
export function standardScenarios(options: StandardOptions = {}): Scenario[] {
  const rows: Scenario[] = [
    {
      id: "publish",
      title: "publish a post that stays private",
      phase: 1,
      async run(scenario) {
        const key = "conformance-publish-1";
        const result = await scenario.adapter.commit(
          scenario.context,
          commitOf(scenario, "Conformance run: publish.", key),
        );
        sentPost(scenario, "publish", result);
        // The steps after this one all need the post, so a refusal ends the run too.
        scenario.state.set(POST_KEY, requireOk(result, "the publish"));
      },
    },
    {
      id: "read-back",
      title: "read the post back",
      phase: 1,
      async run(scenario) {
        await scenario.adapter.readBack(scenario.context, remote(scenario));
      },
    },
    refusedCredential,
  ];
  if (options.image) rows.push(oversizeUpload(options.image));
  rows.push(
    {
      id: "delete",
      title: "delete the post after it was seen",
      phase: 1,
      async run(scenario) {
        await scenario.confirmSeen("the post");
        await deletePost(scenario, remote(scenario).externalId);
      },
    },
    {
      id: "delete-again",
      title: "delete the same post again",
      phase: 1,
      async run(scenario) {
        await scenario.confirmSeen("the post is gone");
        // An answer that the post is gone is silent; any other says it may stand.
        await deletePost(scenario, remote(scenario).externalId);
      },
    },
  );
  return rows;
}

const UTF16_KEY = "utf16";

// A text one UTF-16 unit over the limit when counted in units, and under it when counted in characters; the answer
// says which way the provider counts. The adapter would refuse it before sending, so the provider's own `send` puts
// it on the wire and answers the id of a post that was accepted, which is deleted after it was seen.
export function utf16Scenarios(
  limitUnits: number,
  send: (scenario: ScenarioContext, text: string) => Promise<string | undefined>,
): Scenario[] {
  const text = "\u{1F600}".repeat(Math.floor(limitUnits / 2) + 1);
  return [
    {
      id: "utf16-count",
      title: "a text one UTF-16 unit above the limit",
      phase: 1,
      async run(scenario) {
        const externalId = await send(scenario, text);
        if (externalId !== undefined) scenario.state.set(UTF16_KEY, externalId);
      },
    },
    {
      id: "utf16-delete",
      title: "delete the post of the UTF-16 text if it was accepted",
      phase: 1,
      async run(scenario) {
        const externalId = scenario.state.get(UTF16_KEY);
        if (externalId === undefined) return;
        await scenario.confirmSeen("the post of the UTF-16 text");
        await deletePost(scenario, externalId);
      },
    },
  ];
}

function oversizeUpload(image: { readonly mime: string; readonly maxBytes: number }): Scenario {
  return {
    id: "oversize-upload",
    title: "an upload one byte above the documented image limit",
    phase: 1,
    async run(scenario) {
      const media = images(image.mime, 1, image.maxBytes + 1);
      const input = {
        idempotencyKey: "conformance-upload-1",
        text: "t",
        account: scenario.account,
        mediaIds: [],
      };
      await scenario.adapter.prepare({ ...scenario.context, media }, input);
    },
  };
}
