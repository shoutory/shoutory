import { describe, expect, it } from "vitest";
import { sharePreviewAnswer } from "./share-view.js";
import { type PortalViewRow, portalRequestAnswer, variantsOf } from "./view-model.js";

const CHANNEL = "0191a000-0000-7000-8000-00000000000c";
const ID = "0191a000-0000-7000-8000-00000000000d";
const AT = "2099-06-01T06:00:00.000Z";

// Two settings with published text, one of them a link, one left empty, and one that is no published text.
const settings = {
  headline: "A headline",
  summary: "",
  link: "https://example.test/read",
  audience: "private",
};
const manifest = {
  warningSetting: "warning",
  settingsText: { headline: { max: 256 }, summary: { max: 4096 }, link: { max: 2048, link: true } },
};
const providers = { fixture: { manifest } };
const snapshot = {
  version: 1,
  draft: {
    variants: [
      { channel_id: CHANNEL, locale: null, post_type: "text", text: "hello", parts: [], settings, media: [] },
    ],
  },
  resolved: {
    variants: [{ channel_id: CHANNEL, locale: null, settings }],
    media: {},
    manifestDigest: {},
  },
};
const target = {
  channel_id: CHANNEL,
  locale: null,
  post_type: "text",
  local_due: "2099-06-01T09:00:00",
  due_tz: "UTC",
  due_at: AT,
};
const channels = { [CHANNEL]: { display_name: "Studio", handle: null, provider_id: "fixture" } };

const portal = () => {
  const row: PortalViewRow = {
    request_id: ID,
    post_id: ID,
    version_id: ID,
    version_no: 1,
    kind: "publish",
    state: "open",
    stale: false,
    replaced: false,
    can_decide: true,
    decide_reason: null,
    undo_until: null,
    due_at: null,
    decisions: [],
    targets: [{ ...target, variant_id: ID }],
    channels,
    snapshot,
    sends: {},
    can_hold: false,
    held: false,
  };
  return portalRequestAnswer(row, variantsOf(row), providers).variants[0];
};
const share = () =>
  sharePreviewAnswer(
    {
      snapshot,
      targets: [{ ...target, published_at: null }],
      channels,
      can_comment: false,
      expires_at: AT,
    },
    providers,
  ).variants[0];

describe("the published settings a client is shown", () => {
  it.each([
    ["the approval page", portal],
    ["a preview link", share],
  ])("gives %s every text and link setting that has a value, and no other", (_name, answer) => {
    const shown = answer() as { settings?: unknown };
    expect(shown.settings).toEqual([
      { key: "headline", value: "A headline" },
      { key: "link", value: "https://example.test/read" },
    ]);
  });
});
