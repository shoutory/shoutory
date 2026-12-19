import { describe, expect, it } from "vitest";
import type { Cells } from "./columns.js";
import { type RowContext, typeSettings, validateRow } from "./row.js";

const CH1 = "0192f0aa-0000-7000-8000-000000000001";
const CH2 = "0192f0aa-0000-7000-8000-000000000002";
const OFF = "0192f0aa-0000-7000-8000-000000000003";
const IMG = "0192f0aa-0000-7000-8000-0000000000a1";
const VID = "0192f0aa-0000-7000-8000-0000000000a2";

const context: RowContext = {
  defaultZone: "Africa/Cairo",
  channels: new Map([
    [CH1, { connected: true }],
    [CH2, { connected: true }],
    [OFF, { connected: false }],
  ]),
  labels: new Map([
    ["launch", "label-1"],
    ["sale", "label-2"],
    ...Array.from({ length: 12 }, (_, i): [string, string] => [`l${i}`, `label-n${i}`]),
  ]),
  campaigns: new Map([
    ["spring", { id: "campaign-1", archived: false }],
    ["winter", { id: "campaign-2", archived: true }],
  ]),
  media: new Map<string, "image" | "video">([
    [IMG, "image"],
    [VID, "video"],
  ]),
};

const base: Cells = {
  channels: CH1,
  local_date: "2030-03-04",
  local_time: "09:30",
  text: "hello",
  time_zone: "",
  fold: "",
  media_ids: "",
  labels: "",
  campaign: "",
  link: "",
  title: "",
  alt_text: "",
  first_comment: "",
  media_urls: "",
};
const row = (cells: Partial<Cells>): Cells => ({ ...base, ...cells });
const reasonsOf = (cells: Partial<Cells>) => {
  const result = validateRow(row(cells), context);
  return result.ok ? [] : result.reasons.map((one) => one.reason);
};

describe("validateRow reasons", () => {
  const BAD: [string, Partial<Cells>, string][] = [
    ["an unknown channel", { channels: "0192f0aa-0000-7000-8000-0000000000ff" }, "unknown_channel"],
    ["a channel id that is not an id", { channels: "not-an-id" }, "unknown_channel"],
    ["a disconnected channel", { channels: OFF }, "channel_not_connected"],
    ["no channel", { channels: " " }, "channels_required"],
    ["a duplicate channel in a cell", { channels: `${CH1};${CH1.toUpperCase()}` }, "duplicate_channel"],
    ["a date in another order", { local_date: "04/03/2030" }, "bad_date"],
    ["a date that does not exist", { local_date: "2030-02-30" }, "bad_date"],
    ["a time with seconds", { local_time: "09:30:00" }, "bad_time"],
    ["a time past 23:59", { local_time: "24:00" }, "bad_time"],
    ["a zone name that is not one", { time_zone: "Mars/Base" }, "bad_zone"],
    ["a fold word that is not one", { fold: "first" }, "bad_fold"],
    ["NUL in the text", { text: "a\u0000b" }, "text_has_nul"],
    ["media that is not ready here", { media_ids: "0192f0aa-0000-7000-8000-0000000000ee" }, "unknown_media"],
    ["an image and a video together", { media_ids: `${IMG};${VID}` }, "mixed_media"],
    ["an unknown label", { labels: "launch;nope" }, "unknown_label"],
    [
      "more than ten labels",
      { labels: Array.from({ length: 11 }, (_, i) => `l${i}`).join(";") },
      "too_many_labels",
    ],
    ["an unknown campaign", { campaign: "nope" }, "unknown_campaign"],
    ["an archived campaign", { campaign: "Winter" }, "campaign_archived"],
  ];
  it.each(BAD)("refuses %s with %s", (_what, cells, reason) => {
    expect(reasonsOf(cells)).toContain(reason);
  });

  it("names the form a date or time must have", () => {
    const date = validateRow(row({ local_date: "x" }), context);
    const time = validateRow(row({ local_time: "x" }), context);
    expect(date).toMatchObject({ ok: false, reasons: [{ reason: "bad_date", form: "YYYY-MM-DD" }] });
    expect(time).toMatchObject({ ok: false, reasons: [{ reason: "bad_time", form: "HH:MM" }] });
  });

  it("reports every reason of a row, not only the first", () => {
    expect(reasonsOf({ local_date: "x", campaign: "nope", labels: "nope" })).toEqual([
      "bad_date",
      "unknown_label",
      "unknown_campaign",
    ]);
  });
});

describe("validateRow text, media and date", () => {
  const MEDIA = "https://cdn.example.test/a.png";
  it.each([
    ["no text and no media", { text: " " }, ["text_or_media_required"]],
    ["only media ids", { text: "", media_ids: IMG }, []],
    ["only media links", { text: "", media_urls: MEDIA }, []],
    ["only text", { text: "hello" }, []],
    [
      "eleven media links",
      { media_urls: Array.from({ length: 11 }, (_, i) => `${MEDIA}?${i}`).join(";") },
      ["too_many_media_urls"],
    ],
    ["ten media links", { media_urls: Array.from({ length: 10 }, (_, i) => `${MEDIA}?${i}`).join(";") }, []],
    ["a date and no time", { local_time: "" }, ["bad_time"]],
    ["a time and no date", { local_date: "" }, ["bad_date"]],
    ["no date and no time", { local_date: "", local_time: "" }, []],
  ])("%s gives %j", (_what, cells, reasons) => {
    expect(reasonsOf(cells)).toEqual(reasons);
  });

  it("a blank date and time is a row with no written time, and the new columns come through", () => {
    const result = validateRow(
      row({
        local_date: "",
        local_time: "",
        link: " https://a.test ",
        title: "T",
        alt_text: "A",
        first_comment: "F",
        media_urls: `${MEDIA}; ${MEDIA}`,
        "setting.visibility": "public",
      }),
      context,
    );
    expect(result).toMatchObject({
      ok: true,
      value: {
        localDue: null,
        link: "https://a.test",
        title: "T",
        altText: "A",
        firstComment: "F",
        mediaUrls: [MEDIA],
        settings: { visibility: "public" },
      },
    });
  });
});

describe("typeSettings", () => {
  const DECLARED = { sensitive: false, max_length: 280, tag: "x" };
  it.each([
    ["true", "sensitive", "true", true],
    ["true in capitals", "sensitive", "TRUE", true],
    ["false", "sensitive", "false", false],
    ["a word that is not a boolean", "sensitive", "yes", "yes"],
    ["a blank cell against a boolean", "sensitive", "", ""],
    ["a whole number", "max_length", "12", 12],
    ["a number with a fraction", "max_length", "1.5", "1.5"],
    ["a number past the safe integers", "max_length", "9007199254740993", "9007199254740993"],
    ["a word against a number", "max_length", "true", "true"],
    ["a blank cell against a number", "max_length", "", ""],
    ["a string setting that looks like a number", "tag", "12", "12"],
    ["a string setting that looks like a boolean", "tag", "true", "true"],
    ["a key the channel does not declare", "nope", "true", "true"],
  ])("%s", (_what, key, cell, typed) => {
    expect(typeSettings({ [key]: cell }, DECLARED)).toEqual({ [key]: typed });
  });
});

describe("validateRow value", () => {
  it("builds the post fields, matching names without regard to case and the zone of the workspace by default", () => {
    const result = validateRow(
      row({
        channels: `${CH1.toUpperCase()}; ${CH2}`,
        labels: " Launch ; SALE ",
        campaign: "SPRING",
        media_ids: IMG,
        fold: "Later",
        time_zone: "",
      }),
      context,
    );
    expect(result).toEqual({
      ok: true,
      value: {
        channelIds: [CH1, CH2],
        localDue: "2030-03-04T09:30",
        zone: "Africa/Cairo",
        fold: "later",
        text: "hello",
        mediaIds: [IMG],
        labelIds: ["label-1", "label-2"],
        campaignId: "campaign-1",
        link: "",
        title: "",
        altText: "",
        firstComment: "",
        mediaUrls: [],
        settings: {},
      },
    });
  });

  it("takes the zone named in the row", () => {
    const result = validateRow(row({ time_zone: "Pacific/Chatham" }), context);
    expect(result).toMatchObject({
      ok: true,
      value: { zone: "Pacific/Chatham", fold: null, campaignId: null },
    });
  });
});
