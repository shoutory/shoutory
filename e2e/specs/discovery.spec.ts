import { expect, test } from "@playwright/test";

// The built image carries the developer pages: llms.txt answers, and so does every page it lists, with content of its
// own rather than the web app's page.
test("llms.txt and every page it lists answer with their own content", async ({ request }) => {
  const index = await request.get("/llms.txt");
  expect(index.status()).toBe(200);
  const listed = [...(await index.text()).matchAll(/\]\((\/[^)]+)\)/g)].map((found) => found[1] as string);
  expect(listed.length).toBeGreaterThanOrEqual(7);
  const bodies = new Set<string>();
  for (const path of listed) {
    const answer = await request.get(path);
    expect([path, answer.status()]).toEqual([path, 200]);
    expect([path, answer.headers()["content-type"]?.startsWith("text/html")]).toEqual([path, false]);
    bodies.add(await answer.text());
  }
  expect(bodies.size).toBe(listed.length);
});
