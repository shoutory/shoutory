import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { loadFounder } from "../support/journey";
import { CONNECTORS, errorLeaks, watchErrors } from "../support/publishing";

// Journey: a member imports a CSV of posts. The founder is used as it is, so no member is signed up. The file holds two
// good rows and one with a date written in the wrong form; only the good rows become posts, and the failing row comes
// back in the error file. A person does three things: choose the file, press Import, open the calendar.
const STAMP = Date.now();

test("import a CSV: only the valid rows become scheduled posts and the failing row is downloadable", async ({
  page,
}) => {
  const { workspace } = await loadFounder();
  const errors: string[] = [];
  watchErrors(page, errors);
  const channel = await CONNECTORS.mastodon(page, workspace.id);

  await page.goto(`/w/${workspace.id}/import`);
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

  const pending = page.waitForEvent("download");
  await page.getByTestId("import-errors").click();
  const failed = await readFile(await (await pending).path(), "utf8");
  expect(failed).toContain("Wrong date form");
  expect(failed).toContain("bad_date");

  await page.getByTestId("import-commit").click();
  await expect(page.getByTestId("import-imported")).toHaveText("2 posts were scheduled");
  await expect(page.getByTestId("import-skipped")).toContainText("1 row was skipped");

  await page.getByTestId("import-calendar").click();
  await page.waitForURL(/\/calendar$/);
  expect(await errorLeaks(errors), "no error body holds a secret").toEqual([]);
});
