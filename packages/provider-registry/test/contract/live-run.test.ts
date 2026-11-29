import { existsSync, readdirSync, readFileSync } from "node:fs";
import { loadRecordedAnswers, type Recording } from "@shoutory/provider-sdk/conformance/recorded/loader";
import { describe, expect, it } from "vitest";
import { builtInManifests } from "../../src/index.js";

const providers = new URL("../../../providers/", import.meta.url);

// A provider leaves beta only with a live recording; a simulator recording never counts.
function liveRunProblem(
  lifecycle: "beta" | "ga",
  recordings: readonly Pick<Recording, "origin">[],
): string | undefined {
  if (lifecycle !== "ga" || recordings.some((recording) => recording.origin === "live")) return undefined;
  return "the provider is ga and has no recorded live run";
}

function recordingsOf(id: string) {
  const dir = new URL(`${id}/test/contract/recorded/`, providers);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((file) => file.endsWith(".json"))
    .map((file) => loadRecordedAnswers(readFileSync(new URL(file, dir), "utf8")));
}

describe("a provider with lifecycle ga has a recorded live run", () => {
  it.each(builtInManifests.map((manifest) => manifest as { id: string; lifecycle: "beta" | "ga" }))(
    "the built-in provider $id ($lifecycle)",
    (manifest) => {
      expect(liveRunProblem(manifest.lifecycle, recordingsOf(manifest.id))).toBeUndefined();
    },
  );
});
