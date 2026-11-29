import type { AccountAccess, CommitInput, MediaReader } from "../adapter.js";
import type { ProviderResult } from "../result.js";
import type { Scenario, ScenarioContext } from "./run.js";

export const POST_KEY = "post";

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
    {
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
        await scenario.adapter.commit(scenario.context, commit);
      },
    },
  ];
  if (options.image) rows.push(oversizeUpload(options.image));
  rows.push(
    {
      id: "delete",
      title: "delete the post after it was seen",
      phase: 1,
      async run(scenario) {
        await scenario.confirmSeen("the post");
        await scenario.adapter.delete(scenario.context, remote(scenario));
      },
    },
    {
      id: "delete-again",
      title: "delete the same post again",
      phase: 1,
      async run(scenario) {
        await scenario.confirmSeen("the post is gone");
        await scenario.adapter.delete(scenario.context, remote(scenario));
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
        await scenario.adapter.delete(scenario.context, { externalId, account: scenario.account });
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
