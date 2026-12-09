import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  channelPage,
  click,
  closeApp,
  json,
  mediaPage,
  mediaRow,
  openApp,
  roleOf,
  settle,
  type,
} from "../../../test/support/app";
import { byId, type Call, CH, CHANNELS, stubComposerApi } from "../../../test/support/composer-api";

// The three steps of the CSV import and the states of each. A viewer reads the help and the template and is offered
// no upload. The screen has no drag, so there is no drag alternative to test.
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
  closeApp();
});

const JOB = "0190a000-0000-7000-8000-0000000009a1";
const RAW = { channels: CH.short, time_zone: "", fold: "", media_ids: "", labels: "", campaign: "" };
const ROWS = [
  {
    row_no: 1,
    raw: { ...RAW, local_date: "2031-06-01", local_time: "09:00", text: "Launch day" },
    errors: [],
    valid: true,
    post_id: null,
    commit_error: null,
  },
  {
    row_no: 2,
    raw: { ...RAW, local_date: "2031-6-1", local_time: "09:00", text: "Bad date" },
    errors: [{ reason: "bad_date", column: "local_date", form: "YYYY-MM-DD" }],
    valid: false,
    post_id: null,
    commit_error: null,
  },
  {
    row_no: 3,
    raw: { ...RAW, local_date: "2031-06-02", local_time: "09:00", text: "No label" },
    errors: [{ reason: "unknown_label", column: "labels" }],
    valid: false,
    post_id: null,
    commit_error: null,
  },
];
const VALIDATED = { id: JOB, state: "validated", total: 3, valid: 1, schedulable: 1, invalid: 2 };
const failure = (status: number, code: string, details: Record<string, unknown>) =>
  json({ error: { code, message: "words the user must never see", requestId: "req-7", details } }, status);

type Answer = Response | Promise<Response> | undefined;
interface Setup {
  role?: string;
  upload?: () => Answer;
  job?: () => Answer;
  commit?: () => Answer;
  channels?: () => Response;
  answer?: (call: Call) => Answer;
}

const STARTED = { id: JOB, state: "committing", mode: "schedule" };

function importApi(setup: Setup) {
  // The commit only starts the work; the job reads as done once a commit has been answered.
  let committed = false;
  const commitAnswer = (): Answer => {
    const answer = (setup.commit ?? (() => json({ data: STARTED })))();
    void Promise.resolve(answer).then((made) => {
      committed ||= made?.ok === true;
    });
    return answer;
  };
  return (call: Call): Answer => {
    const custom = setup.answer?.(call);
    if (custom !== undefined) return custom;
    const key = `${call.method} ${call.path.replace(JOB, ":job").split("?")[0]}`;
    const table: Record<string, () => Answer> = {
      "PUT imports": setup.upload ?? (() => json({ data: { id: JOB, state: "staged", total: 3 } }, 201)),
      "POST imports/:job/validate": () => json({ data: { id: JOB, state: "fetching", total: 3 } }),
      "GET imports/:job":
        setup.job ??
        (() =>
          json({
            data: committed
              ? { ...VALIDATED, state: "done", imported: 1, failed: 0, mode: "schedule" }
              : { ...VALIDATED, imported: 0, failed: 0 },
          })),
      "GET imports/:job/rows": () =>
        json({
          data: {
            items: call.query.get("only") === "invalid" ? ROWS.filter((row) => !row.valid) : ROWS,
            next_cursor: null,
          },
        }),
      "POST imports/:job/commit": commitAnswer,
      "DELETE imports/:job": () => json({ data: { id: JOB, state: "cancelled", kept_media: 0 } }),
    };
    return table[key]?.();
  };
}

async function open(setup: Setup = {}, locale: "en" | "ar" = "en") {
  const stub = stubComposerApi({
    channelList: setup.channels ?? (() => channelPage(CHANNELS, null, [])),
    mediaList: () => mediaPage([mediaRow()]),
    ...(setup.role === undefined ? {} : { workspaces: roleOf(setup.role) }),
    answer: importApi(setup),
  });
  await openApp("/w/w1/import", locale);
  await settle();
  return stub;
}

const csv = (size = 200, name = "posts.csv") =>
  new File([new Uint8Array(size).fill(97)], name, { type: "text/csv" });
async function pick(file: File) {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]');
  if (!input) throw new Error("the page has no file input");
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await settle();
}
const press = async (id: string) => {
  await click(byId(id) as HTMLElement);
  await settle();
};
const calls = (stub: ReturnType<typeof stubComposerApi>, method: string, part: string) =>
  stub.mock.calls.filter(([url, init]) => String(url).includes(part) && (init?.method ?? "GET") === method);
const keysOf = (stub: ReturnType<typeof stubComposerApi>) =>
  calls(stub, "POST", "/commit").map(
    ([, init]) => ((init?.headers ?? {}) as Record<string, string>)["Idempotency-Key"],
  );
const text = () => document.body.textContent ?? "";
const upload = async (setup: Setup = {}) => {
  const stub = await open(setup);
  await pick(csv());
  return stub;
};

describe("the first step", () => {
  it("offers the template, the file chooser, the help with every column and the channel ids", async () => {
    await open();
    expect(byId("import-template")?.getAttribute("href")).toBe("/api/v1/workspaces/w1/imports/template.csv");
    expect(byId("import-template")?.hasAttribute("download")).toBe(true);
    expect(document.querySelector<HTMLInputElement>('input[type="file"]')?.accept).toBe(".csv,text/csv");
    expect(document.querySelectorAll('[data-testid="import-columns"] tbody tr')).toHaveLength(9);
    expect(byId("import-channel-ids")?.textContent).toContain(CH.short);
    expect(byId("import-channel-ids")?.textContent).toContain("Short One");
    expect(text()).toContain("CSV UTF-8");
  });

  it("says the channels did not load and still offers the upload", async () => {
    await open({ channels: () => json({ error: { code: "internal_error", requestId: "r" } }, 500) });
    expect(byId("import-channels-failed")?.textContent).toContain("We could not load your channels");
    expect(byId("import-choose")).not.toBeNull();
  });

  it("a viewer reads the help and the template and is offered no upload", async () => {
    await open({ role: "viewer" });
    expect(byId("import-choose")).toBeNull();
    expect(byId("import-read-only")?.textContent).toContain("cannot import");
    expect(byId("import-template")).not.toBeNull();
    expect(byId("import-help")).not.toBeNull();
  });

  it("sends the chosen file in one PUT with its name, and shows the review only after the server answered", async () => {
    const hold: { release: () => void } = { release: () => undefined };
    const stub = await open({
      answer: (call) =>
        call.method === "POST" && call.path.endsWith("/validate")
          ? new Promise<Response>((resolve) => {
              hold.release = () => resolve(json({ data: VALIDATED }));
            })
          : undefined,
    });
    const file = csv(200, "my posts.csv");
    await pick(file);
    const puts = calls(stub, "PUT", "/imports");
    expect(puts).toHaveLength(1);
    expect(String(puts[0]?.[0])).toBe("/api/v1/workspaces/w1/imports?file_name=my%20posts.csv");
    expect(puts[0]?.[1]?.body).toBe(file);
    expect(byId("import-reading")?.textContent).toContain("Reading and checking");
    expect(byId("import-valid-count")).toBeNull();
    await act(async () => hold.release());
    await settle();
    expect(byId("import-valid-count")?.textContent).toBe("1 row is valid");
  });
});

describe("the review", () => {
  it("shows the counts and every row with its reasons in words", async () => {
    await upload();
    expect(byId("import-valid-count")?.textContent).toBe("1 row is valid");
    expect(byId("import-invalid-count")?.textContent).toBe("2 rows have problems and are skipped");
    const rows = [...document.querySelectorAll('[data-testid="import-row"]')];
    expect(rows.map((row) => row.getAttribute("data-valid"))).toEqual(["true", "false", "false"]);
    expect(rows[1]?.textContent).toContain("Write the date as YYYY-MM-DD.");
    expect(rows[2]?.textContent).toContain("A label name does not exist.");
    expect(text()).not.toContain("bad_date");
    expect(byId("import-commit")?.textContent).toBe("Import 1 valid row");
    expect(byId("import-errors")?.getAttribute("href")).toBe(
      `/api/v1/workspaces/w1/imports/${JOB}/errors.csv`,
    );
  });

  it("the filter reads only the rows with a problem", async () => {
    const stub = await upload();
    const switchInput = document.querySelector<HTMLInputElement>(
      '[data-testid="import-review"] input[role="switch"]',
    );
    await click(switchInput as HTMLElement);
    await settle();
    expect(String(calls(stub, "GET", "/rows").at(-1)?.[0])).toContain("only=invalid");
    expect(document.querySelectorAll('[data-testid="import-row"]')).toHaveLength(2);
  });

  it("cancel deletes the job and returns to the upload", async () => {
    const stub = await upload();
    await press("import-cancel");
    expect(calls(stub, "DELETE", `/imports/${JOB}`)).toHaveLength(1);
    expect(byId("import-upload")).not.toBeNull();
    expect(byId("import-review")).toBeNull();
  });

  it("a file with no valid row cannot be imported and says why", async () => {
    await open({
      job: () => json({ data: { ...VALIDATED, valid: 0, invalid: 3, imported: 0, failed: 0 } }),
    });
    await pick(csv());
    const commit = byId("import-commit");
    expect(commit?.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(commit?.getAttribute("aria-describedby") ?? "")?.textContent).toContain(
      "nothing to import",
    );
  });
});

describe("the import", () => {
  it("is busy while it runs, then counts what was scheduled and offers the errors, the calendar and another file", async () => {
    const hold: { release: () => void } = { release: () => undefined };
    const stub = await upload({
      commit: () =>
        new Promise<Response>((resolve) => {
          hold.release = () => resolve(json({ data: { id: JOB, state: "done", imported: 1, failed: 0 } }));
        }),
    });
    await press("import-commit");
    expect(byId("import-commit")?.getAttribute("aria-busy")).toBe("true");
    expect(byId("import-working")?.textContent).toContain("Importing");
    expect(byId("import-cancel")?.getAttribute("aria-disabled")).toBe("true");
    expect(byId("import-imported")).toBeNull();
    expect(keysOf(stub)[0]).toMatch(/^[0-9a-f-]{36}$/);
    await act(async () => hold.release());
    await settle();
    expect(byId("import-imported")?.textContent).toBe("1 post was scheduled");
    expect(byId("import-skipped")?.textContent).toContain("2 rows were skipped");
    expect(byId("import-errors")).not.toBeNull();
    expect(byId("import-calendar")?.getAttribute("href")).toBe("/w/w1/calendar");
    await press("import-again");
    expect(byId("import-upload")).not.toBeNull();
  });

  it("a failed import keeps the review, explains it, and pressing again sends the same key", async () => {
    let attempt = 0;
    const stub = await upload({
      commit: () =>
        ++attempt === 1
          ? json({ error: { code: "internal_error", requestId: "r" } }, 500)
          : json({ data: { id: JOB, state: "done", imported: 1, failed: 0 } }),
    });
    await press("import-commit");
    expect(text()).toContain("The import did not finish");
    expect(byId("import-review")).not.toBeNull();
    await press("import-commit");
    expect(byId("import-imported")).not.toBeNull();
    const keys = keysOf(stub);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });
});

const CASES: [string, () => Answer, string][] = [
  [
    "not UTF-8",
    () => failure(422, "unprocessable_content", { reason: "not_utf8" }),
    "This file is not UTF-8",
  ],
  ["a NUL", () => failure(422, "unprocessable_content", { reason: "contains_nul" }), "cannot be read"],
  ["not a CSV", () => failure(422, "unprocessable_content", { reason: "malformed_csv" }), "not a valid CSV"],
  [
    "too many rows",
    () => failure(422, "unprocessable_content", { reason: "too_many_rows" }),
    "too many rows",
  ],
  ["no rows", () => failure(422, "unprocessable_content", { reason: "no_rows" }), "This file has no rows"],
  [
    "a row too large to store",
    () => failure(422, "unprocessable_content", { reason: "record_too_large" }),
    "A row of this file is too large",
  ],
  ["too large", () => failure(413, "payload_too_large", {}), "This file is too large"],
  [
    "the open-job cap",
    () => failure(429, "too_many_requests", { reason: "open_job_cap" }),
    "or wait 24 hours after its last change",
  ],
  ["other files being read", () => failure(429, "too_many_requests", {}), "Other files are being read"],
  ["an unknown refusal", () => failure(500, "internal_error", {}), "We could not take this file"],
];

describe("a file that is not taken", () => {
  it.each(CASES)(
    "%s is explained in words, with nothing imported and no review",
    async (_name, upload_, words) => {
      await open({ upload: upload_ });
      await pick(csv());
      expect(byId("import-failure")?.textContent).toContain(words);
      expect(byId("import-failure")?.textContent).not.toContain("words the user must never see");
      expect(byId("import-review")).toBeNull();
      expect(document.querySelector('[role="alert"]')).not.toBeNull();
    },
  );

  it("a header that does not match names the columns to fix and the ones a file may hold", async () => {
    await open({
      upload: () =>
        json(
          {
            error: {
              code: "unprocessable_content",
              requestId: "r",
              details: { reason: "unknown_column", columns: ["colour"], expected: ["channels", "text"] },
            },
          },
          422,
        ),
    });
    await pick(csv());
    expect(byId("import-failure-columns")?.textContent).toBe("Columns to fix: colour");
    expect(byId("import-failure-expected")?.textContent).toBe("Columns a file may hold: channels, text");
  });
});

describe("a file that is not sent or not reached", () => {
  it("a file over 2 MB is refused before it is sent", async () => {
    const stub = await open();
    await pick(csv(2 * 1024 * 1024 + 1));
    expect(calls(stub, "PUT", "/imports")).toHaveLength(0);
    expect(byId("import-failure")?.getAttribute("data-reason")).toBe("too_large");
  });

  it("a pick made offline sends nothing and says so", async () => {
    const stub = await open();
    act(() => void window.dispatchEvent(new Event("offline")));
    expect(byId("import-choose")?.getAttribute("aria-disabled")).toBe("true");
    await pick(csv());
    expect(calls(stub, "PUT", "/imports")).toHaveLength(0);
    expect(byId("import-failure")?.getAttribute("data-reason")).toBe("offline");
  });

  it("a network failure says the server cannot be reached", async () => {
    await open({ upload: () => Promise.reject(new TypeError("failed to fetch")) });
    await pick(csv());
    expect(byId("import-failure")?.getAttribute("data-reason")).toBe("offline");
  });
});

describe("opening the import of an earlier upload of the same file", () => {
  const JOB_STATES: [string, string, string][] = [
    ["a checked job opens at the review", "validated", "import-review"],
    ["a finished job opens at its result", "done", "import-done"],
    ["a job that was never checked is checked first", "staged", "import-review"],
  ];
  it.each(JOB_STATES)("%s", async (_name, state, shows) => {
    const stub = await open({
      upload: () => failure(409, "conflict", { reason: "duplicate_file", job_id: JOB }),
      job: () => json({ data: { ...VALIDATED, state, imported: 1, failed: 0 } }),
    });
    await pick(csv());
    expect(byId("import-failure")?.textContent).toContain("already uploaded");
    await press("import-open-earlier");
    expect(calls(stub, "GET", `/imports/${JOB}`).length).toBeGreaterThan(0);
    expect(calls(stub, "POST", `/imports/${JOB}/validate`)).toHaveLength(state === "staged" ? 1 : 0);
    expect(byId(shows)).not.toBeNull();
  });

  it("a job that is still being made is waited for and then shows its result", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let asked = 0;
    await open({
      upload: () => failure(409, "conflict", { reason: "duplicate_file", job_id: JOB }),
      job: () =>
        json({
          data: { ...VALIDATED, state: ++asked === 1 ? "committing" : "done", imported: 1, failed: 0 },
        }),
    });
    await pick(csv());
    await press("import-open-earlier");
    expect(byId("import-done")).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    await settle();
    expect(byId("import-done")).not.toBeNull();
  });

  it("an earlier import that cannot be read says so", async () => {
    await open({
      upload: () => failure(409, "conflict", { reason: "duplicate_file", job_id: JOB }),
      job: () => failure(404, "not_found", {}),
    });
    await pick(csv());
    await press("import-open-earlier");
    expect(byId("import-failure")).not.toBeNull();
    expect(byId("import-review")).toBeNull();
  });
});

describe("the tables", () => {
  it("the rows table has a caption, column headers, a labelled focusable scroll region and a live count", async () => {
    await upload();
    const region = document.querySelector<HTMLElement>('[data-testid="import-rows"] section[aria-label]');
    expect(region?.tabIndex).toBe(0);
    expect(region?.getAttribute("aria-label")).toBe("Rows of the file with their results");
    expect(region?.querySelector("caption")?.textContent).toBe("Rows of the file with their results");
    expect(region?.querySelectorAll('th[scope="col"]')).toHaveLength(5);
    const shown = byId("import-shown");
    expect(shown?.getAttribute("aria-live")).toBe("polite");
    expect(shown?.textContent).toBe("3 rows shown");
  });

  it("the column table of the help has a caption and a labelled focusable scroll region", async () => {
    await open();
    const table = byId("import-columns");
    expect(table?.querySelector("caption")?.textContent).toBe("Columns of the file");
    expect(table?.querySelectorAll('th[scope="col"]')).toHaveLength(3);
    const region = table?.closest<HTMLElement>("section[aria-label]");
    expect([region?.tabIndex, region?.getAttribute("aria-label")]).toEqual([0, "Columns of the file"]);
  });

  it("announces more rows after Show more", async () => {
    let page = 0;
    await open({
      answer: (call) =>
        call.method === "GET" && call.path.endsWith("/rows")
          ? json({
              data: {
                items: page++ === 0 ? ROWS.slice(0, 2) : ROWS.slice(2),
                next_cursor: page === 1 ? 2 : null,
              },
            })
          : undefined,
    });
    await pick(csv());
    expect(byId("import-shown")?.textContent).toBe("2 rows shown");
    await press("import-more");
    expect(byId("import-shown")?.textContent).toBe("3 rows shown");
    expect(byId("import-more")).toBeNull();
  });
});

describe("a slow channel list", () => {
  it("says it is loading in the help and does not hold back the upload", async () => {
    await open({ channels: () => new Promise(() => undefined) as unknown as Response });
    expect(byId("import-choose")).not.toBeNull();
    expect(byId("import-help")?.querySelector('[role="status"][aria-busy="true"]')).not.toBeNull();
  });
});

describe("in Arabic", () => {
  it("shows the page, the steps and a row's reason in Arabic", async () => {
    await open({}, "ar");
    expect(text()).toContain("استيراد المنشورات");
    expect(byId("import-template")?.textContent).toBe("تنزيل القالب");
    await pick(csv());
    expect(byId("import-valid-count")?.textContent).toBe("صف واحد صحيح");
    expect(byId("import-invalid-count")?.textContent).toContain("صفان");
    expect(document.querySelectorAll('[data-testid="import-row"]')[2]?.textContent).toContain(
      "اسم تسمية غير موجود.",
    );
  });
});

describe("the steps", () => {
  it("marks the current step and moves focus to the heading when the step changes", async () => {
    await open();
    expect(
      document.querySelector('[data-testid="import-steps"] [aria-current="step"]')?.getAttribute("data-step"),
    ).toBe("upload");
    await pick(csv());
    expect(
      document.querySelector('[data-testid="import-steps"] [aria-current="step"]')?.getAttribute("data-step"),
    ).toBe("review");
    expect(document.activeElement?.tagName).toBe("H1");
  });
});

describe("a job the worker reads and makes", () => {
  it("shows how far the fetch of the links has come and opens the review when it ends", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let asked = 0;
    await open({
      job: () =>
        json({
          data:
            ++asked === 1
              ? { ...VALIDATED, state: "fetching", fetched: 1, imported: 0, failed: 0 }
              : { ...VALIDATED, imported: 0, failed: 0 },
        }),
    });
    await pick(csv());
    expect(byId("import-reading")?.textContent).toContain("1 of 3 rows done");
    expect(byId("import-review")).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    await settle();
    expect(byId("import-review")).not.toBeNull();
  });

  it("sends the way the posts are made, schedule unless drafts is chosen", async () => {
    const stub = await upload();
    await press("import-mode-drafts");
    await press("import-commit");
    expect(calls(stub, "POST", "/commit").map(([, init]) => init?.body)).toEqual([
      JSON.stringify({ mode: "drafts" }),
    ]);
  });

  it("shows a proposed slot for a row with no written time", async () => {
    await open({
      answer: (call) =>
        call.method === "GET" && call.path.endsWith("/rows")
          ? json({
              data: {
                items: [
                  {
                    ...ROWS[0],
                    raw: { ...RAW, local_date: "", local_time: "", text: "Takes a slot" },
                    slot_at: "2031-06-03T09:00:00.000Z",
                  },
                ],
                next_cursor: null,
              },
            })
          : undefined,
    });
    await pick(csv());
    expect(byId("import-row-proposed")?.textContent).toContain("proposed");
  });
});

describe("the edit of a row", () => {
  const edited = { row_no: 1, version: 2, errors: [], valid: true };
  const patch = (answer: () => Answer) => (call: Call) => (call.method === "PATCH" ? answer() : undefined);

  it("sends the cells with the version the row was read at, then asks the job for its counts again", async () => {
    const stub = await open({ answer: patch(() => json({ data: edited })) });
    await pick(csv());
    await press("import-row-edit-open");
    type(byId("import-edit-text") as HTMLInputElement, "Better text");
    await press("import-edit-save");
    const init = calls(stub, "PATCH", "/rows/1")[0]?.[1];
    const headers = (init?.headers ?? {}) as Record<string, string>;
    expect([
      headers["If-Match"],
      (JSON.parse(String(init?.body)) as { cells: { text: string } }).cells.text,
    ]).toEqual(['"1"', "Better text"]);
    expect(byId("import-row-edit")).toBeNull();
    expect(calls(stub, "GET", `/imports/${JOB}`).length).toBeGreaterThan(1);
  });
});

describe("the done step after edits", () => {
  const edited = { row_no: 1, version: 2, errors: [], valid: true };
  const patch = (answer: () => Answer) => (call: Call) => (call.method === "PATCH" ? answer() : undefined);

  it("reports no skipped row after the edits fixed every problem the file was first read with", async () => {
    let fixed = false;
    let committed = false;
    await open({
      answer: patch(() => {
        fixed = true;
        return json({ data: edited });
      }),
      job: () =>
        json({
          data: fixed
            ? {
                ...VALIDATED,
                state: committed ? "done" : "validated",
                valid: 3,
                schedulable: 3,
                invalid: 0,
                imported: committed ? 3 : 0,
                failed: 0,
                mode: "schedule",
              }
            : { ...VALIDATED, imported: 0, failed: 0 },
        }),
      commit: () => {
        committed = true;
        return json({ data: STARTED });
      },
    });
    await pick(csv());
    await press("import-row-edit-open");
    await press("import-edit-save");
    await press("import-commit");
    expect(byId("import-imported")?.textContent).toBe("3 posts were scheduled");
    expect([byId("import-skipped"), byId("import-errors")]).toEqual([null, null]);
  });
});

describe("a stale edit of a row", () => {
  const patch = (answer: () => Answer) => (call: Call) => (call.method === "PATCH" ? answer() : undefined);

  it("says a stale row was changed somewhere else and keeps the editor open", async () => {
    await open({ answer: patch(() => failure(409, "conflict", {})) });
    await pick(csv());
    await press("import-row-edit-open");
    await press("import-edit-save");
    expect(text()).toContain("changed somewhere else");
    expect(byId("import-row-edit")).not.toBeNull();
  });
});

describe("cancelling an import", () => {
  const FETCHING = { ...VALIDATED, state: "fetching", fetched: 1, imported: 0, failed: 0 };
  const cancelled = (kept: number) => (call: Call) =>
    call.method === "DELETE" ? json({ data: { id: JOB, state: "cancelled", kept_media: kept } }) : undefined;

  it("is offered while the links are fetching and says how many fetched files stay in the library", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const stub = await open({ job: () => json({ data: FETCHING }), answer: cancelled(2) });
    await pick(csv());
    expect(byId("import-reading")?.textContent).toContain("Fetching");
    await press("import-cancel");
    expect(calls(stub, "DELETE", `/imports/${JOB}`)).toHaveLength(1);
    expect(byId("import-kept")?.textContent).toContain("2 files");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    await settle();
    expect([byId("import-failure"), byId("import-review")]).toEqual([null, null]);
    expect(byId("import-upload")).not.toBeNull();
  });

  it("from the review says how many fetched files stay too", async () => {
    await open({ answer: cancelled(1) });
    await pick(csv());
    await press("import-cancel");
    expect(byId("import-kept")?.textContent).toContain("1 file");
  });

  it("a reopened job that is still fetching waits and shows the fetch, never the review", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let asked = 0;
    await open({
      upload: () => failure(409, "conflict", { reason: "duplicate_file", job_id: JOB }),
      job: () => json({ data: ++asked < 3 ? FETCHING : { ...VALIDATED, imported: 0, failed: 0 } }),
    });
    await pick(csv());
    await press("import-open-earlier");
    expect(byId("import-reading")?.textContent).toContain("Fetching");
    expect(byId("import-review")).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    await settle();
    expect(byId("import-review")).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    await settle();
    expect(byId("import-review")).not.toBeNull();
  });
});

describe("a row that has a reason and no slot", () => {
  const SLOTLESS = {
    ...ROWS[0],
    raw: { ...RAW, local_date: "", local_time: "", text: "No slot" },
    slot_at: null,
    slot_reason: "queue_choice_required",
  };
  const withRows = (items: unknown[]) => (call: Call) =>
    call.method === "GET" && call.path.endsWith("/rows")
      ? json({ data: { items, next_cursor: null } })
      : undefined;

  it("stays valid, says why it has no slot, and the counts name the rows that can be scheduled", async () => {
    await open({
      answer: withRows([SLOTLESS]),
      job: () => json({ data: { ...VALIDATED, valid: 1, schedulable: 0, imported: 0, failed: 0 } }),
    });
    await pick(csv());
    expect(byId("import-row")?.getAttribute("data-valid")).toBe("true");
    expect(byId("import-row-slot-reason")?.textContent).toContain("More than one queue");
    expect(byId("import-schedulable-count")?.textContent).toContain("No row can be scheduled");
  });

  it("a row whose link was not fetched because this server fetches none says so", async () => {
    await open({
      answer: withRows([
        { ...ROWS[1], errors: [{ reason: "fetching_off", column: "media_urls" }], valid: false },
      ]),
    });
    await pick(csv());
    expect(byId("import-row-reason")?.textContent).toContain("does not fetch links");
  });
});

describe("attaching files to a row in the edit", () => {
  const MEDIUM = "0190a000-0000-7000-8000-0000000000f1";
  const attached = { row_no: 1, version: 2, errors: [], valid: true };
  const patch = (call: Call) => (call.method === "PATCH" ? json({ data: attached }) : undefined);
  const sentCells = (stub: ReturnType<typeof stubComposerApi>) =>
    (JSON.parse(String(calls(stub, "PATCH", "/rows/1")[0]?.[1]?.body)) as { cells: Record<string, string> })
      .cells;

  it("adds a file from the library and sends its id with the row", async () => {
    const stub = await open({ answer: patch });
    await pick(csv());
    await press("import-row-edit-open");
    await press("import-edit-library");
    await click(document.querySelector<HTMLElement>('[data-testid="library-add"]') as HTMLElement);
    await settle();
    expect(byId("import-edit-media")?.textContent).toContain("photo.png");
    await press("import-edit-save");
    expect(sentCells(stub).media_ids).toBe(MEDIUM);
  });

  it.each([
    ["en", "Remove photo.png"],
    ["ar", "إزالة photo.png"],
  ] as const)("names the file on its remove button for a screen reader (%s)", async (locale, label) => {
    await open({ answer: patch }, locale);
    await pick(csv());
    await press("import-row-edit-open");
    await press("import-edit-library");
    await click(document.querySelector<HTMLElement>('[data-testid="library-add"]') as HTMLElement);
    await settle();
    expect(byId("import-edit-media-remove")?.getAttribute("aria-label")).toBe(label);
  });

  it("uploads a file from the device and sends its id with the row", async () => {
    const stub = await open({
      answer: (call) =>
        call.method === "POST" && call.path === "media"
          ? json({ data: { id: MEDIUM, duplicate: true } }, 201)
          : patch(call),
    });
    await pick(csv());
    await press("import-row-edit-open");
    const input = document.querySelector<HTMLInputElement>('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(input, "files", {
      value: [new File([new Uint8Array([1, 2, 3])], "photo.png", { type: "image/png" })],
      configurable: true,
    });
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    for (let turn = 0; turn < 500 && byId("upload-duplicate") === null; turn += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }
    await press("import-edit-save");
    expect(sentCells(stub).media_ids).toBe(MEDIUM);
  });
});
