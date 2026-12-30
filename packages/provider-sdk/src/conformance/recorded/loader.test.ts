import { describe, expect, it } from "vitest";
import { loadRecordedAnswers } from "./loader.js";

const entry = {
  request: { method: "POST", url: "https://api.fixture.example/posts", headers: {}, body: "{}" },
  response: { status: 201, headers: { "content-type": "application/json" }, body: '{"id":"post-1"}' },
};
const file = (exchanges: unknown[], origin: unknown = "simulator") => JSON.stringify({ origin, exchanges });

describe("recorded-answer loader", () => {
  it.each(["live", "simulator"] as const)("returns the origin and exchanges of a %s file", (origin) => {
    // Nothing a live recording must not hold.
    const bare = { ...entry, response: { ...entry.response, body: '{"ok":true}' } };
    const clean = { ...bare, request: { ...entry.request, body: "{}" } };
    expect(loadRecordedAnswers(file([clean], origin))).toEqual({ origin, exchanges: [clean] });
  });

  const dated = {
    ...entry,
    request: { ...entry.request, body: "{}" },
    response: {
      status: 200,
      headers: { date: "Thu, 14 Mar 2024 08:12:05 GMT" },
      body: '{"ok":true}',
    },
  };

  it.each([
    ["a live recording that says when it was made", file([dated], "live")],
    ["not JSON", "{"],
    ["a bare list with no origin", JSON.stringify([entry])],
    ["an origin that is neither live nor simulator", file([entry], "recorded")],
    ["a status outside HTTP", file([{ ...entry, response: { ...entry.response, status: 99 } }])],
    ["a header that is not text", file([{ ...entry, request: { ...entry.request, headers: { a: 1 } } }])],
    [
      "a raw capture with a credential header",
      file([
        {
          ...entry,
          request: {
            ...entry.request,
            headers: { authorization: `Bearer ${["raw", "capture", "1"].join("-")}` },
          },
        },
      ]),
    ],
    [
      "a raw capture with a token in the answer",
      file([
        {
          ...entry,
          response: {
            ...entry.response,
            body: JSON.stringify({ refresh_token: ["raw", "capture", "2"].join("-") }),
          },
        },
      ]),
    ],
    ["no exchange at all", file([])],
    ["an empty list of steps", JSON.stringify({ origin: "simulator", scenarios: [], exchanges: [entry] })],
    ["more than 500 exchanges", file(Array.from({ length: 501 }, () => entry))],
    ["a file over 5 MiB", `{"origin":"live","exchanges":[${" ".repeat(5_242_880)}]}`],
  ])("refuses %s", (_name, text) => {
    expect(() => loadRecordedAnswers(text)).toThrow();
  });
});
