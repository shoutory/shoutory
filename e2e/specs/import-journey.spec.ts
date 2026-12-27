import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { crc32 } from "node:zlib";
import { type APIRequestContext, expect, type Page, test } from "@playwright/test";
import { loadFounder } from "../support/journey";
import { CONNECTORS, errorLeaks, watchErrors } from "../support/publishing";
import { APP_ORIGIN } from "../support/stack";

// Journey: a member imports a CSV of posts. The founder is used as it is, so no member is signed up. The file holds two
// good rows and one with a date written in the wrong form; the failing row comes back in the error file, is fixed in the
// review, one row gets another time and an image from the library, and then every row is saved as a draft. A person
// chooses the file, fixes the rows, presses Import and opens the calendar.
const STAMP = Date.now();
const WEB_CLIENT = { origin: APP_ORIGIN, "x-shoutory-client": "web" };
const PIXEL = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

// The library keeps one medium per set of bytes, and the founder's workspace is shared with the other journeys, so a
// picture other specs also upload would answer with their medium, already stored. A comment chunk of this run's own
// makes the bytes this run's alone.
function ownPng(): Buffer {
  const body = Buffer.concat([Buffer.from("tEXt"), Buffer.from(`Comment\0import-journey-${STAMP}`)]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length - 4);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  const end = PIXEL.length - 12;
  return Buffer.concat([PIXEL.subarray(0, end), length, body, crc, PIXEL.subarray(end)]);
}
const PNG = ownPng();

// The library lists its rows once, so the image must be ready, with its stripped copy, before the dialog opens.
async function uploadImage(request: APIRequestContext, workspace: string): Promise<void> {
  const base = `/api/v1/workspaces/${workspace}/media`;
  const registered = await request.post(base, {
    headers: { ...WEB_CLIENT, "idempotency-key": randomUUID() },
    data: {
      file_name: `import-image-${STAMP}.png`,
      mime: "image/png",
      byte_size: PNG.length,
      sha256: createHash("sha256").update(PNG).digest("hex"),
    },
  });
  expect(registered.status()).toBe(201);
  const media = ((await registered.json()) as { data: { id: string } }).data.id;
  const stored = await request.put(`${base}/${media}/original`, {
    headers: { ...WEB_CLIENT, "content-type": "application/octet-stream" },
    data: PNG,
  });
  expect(stored.ok()).toBe(true);
  const completed = await request.post(`${base}/${media}/complete`, {
    headers: { ...WEB_CLIENT, "idempotency-key": randomUUID() },
  });
  expect(completed.ok()).toBe(true);
  await expect
    .poll(
      async () => {
        const read = await request.get(`${base}/${media}`);
        const data = ((await read.json()) as { data: { state: string; derivatives: Record<string, string> } })
          .data;
        return `${data.state} ${data.derivatives.stripped ?? "none"}`;
      },
      { timeout: 20_000, intervals: [500, 1_000] },
    )
    .toBe("ready ready");
}

async function uploadRows(page: Page, workspace: string, channel: string): Promise<void> {
  await page.goto(`/w/${workspace}/import`);
  await expect(page.getByTestId("import-template")).toBeVisible();
  await page.getByTestId("import-help").locator("summary").click();
  await expect(page.getByTestId("import-channel-ids")).toContainText(channel);

  const rows = [
    `${channel},2031-06-01,09:00,Imported one ${STAMP}`,
    `${channel},2031-6-2,09:00,Wrong date form ${STAMP}`,
    `${channel},2031-06-03,09:00,Imported two ${STAMP}`,
  ];
  await page.locator('input[type="file"]').setInputFiles({
    name: "posts.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(`channels,local_date,local_time,text\n${rows.join("\n")}\n`),
  });

  await expect(page.getByTestId("import-valid-count")).toHaveText("2 rows are valid");
  await expect(page.getByTestId("import-invalid-count")).toHaveText("1 row has a problem and is skipped");
  await expect(page.getByTestId("import-row").nth(1)).toContainText("Write the date as YYYY-MM-DD.");
}

async function fixTheDate(page: Page): Promise<void> {
  const pending = page.waitForEvent("download");
  await page.getByTestId("import-errors").click();
  // A browser that runs in a container gives a download no path here, so it is saved into the test's folder.
  const saved = test.info().outputPath("failed-rows.csv");
  await (await pending).saveAs(saved);
  const failed = await readFile(saved, "utf8");
  expect(failed).toContain("Wrong date form");
  expect(failed).toContain("Write the date as YYYY-MM-DD.");
  expect(failed).not.toContain("bad_date");

  await page.getByTestId("import-row").nth(1).getByTestId("import-row-edit-open").click();
  await page.getByTestId("import-edit-date").fill("2031-06-02");
  await page.getByTestId("import-edit-save").click();
  await expect(page.getByTestId("import-valid-count")).toHaveText("3 rows are valid");
  await expect(page.getByTestId("import-invalid-count")).toHaveText("No row has a problem");
}

async function changeTimeAndAttach(page: Page): Promise<void> {
  await page.getByTestId("import-row").nth(0).getByTestId("import-row-edit-open").click();
  await page.getByTestId("import-edit-time").fill("10:30");
  await page.getByTestId("import-edit-library").click();
  await page.getByTestId("library-dialog").getByTestId("library-add").first().click();
  await expect(page.getByTestId("import-edit-media")).toContainText(".png");
  await page.getByTestId("import-edit-save").click();
  await expect(page.getByTestId("import-row-edit")).toHaveCount(0);
  await expect(page.getByTestId("import-valid-count")).toHaveText("3 rows are valid");
}

test("import a CSV: the failing row is fixable, a row gets another time and a library image, then every row is saved as a draft", async ({
  page,
  request,
}) => {
  const { workspace } = await loadFounder();
  const errors: string[] = [];
  watchErrors(page, errors);
  const channel = await CONNECTORS.mastodon(page, workspace.id);
  await uploadImage(request, workspace.id);

  await uploadRows(page, workspace.id, channel);
  await fixTheDate(page);
  await changeTimeAndAttach(page);

  await page.getByTestId("import-mode-drafts").click();
  await page.getByTestId("import-commit").click();
  await expect(page.getByTestId("import-imported")).toHaveText("3 drafts were saved");
  await expect(page.getByTestId("import-skipped")).toHaveCount(0);

  await page.getByTestId("import-calendar").click();
  await page.waitForURL(/\/calendar$/);
  expect(await errorLeaks(errors), "no error body holds a secret").toEqual([]);
});
