import type { Fixture } from "../integration/auth/harness.js";

const SENDS = /\/posts\/([0-9a-f-]{36})\/(?:publish|schedule|queue)$/i;
const NO_POST = "00000000-0000-7000-8000-000000000000";

/**
 * The header a page sends with a publish, a schedule and a queue add: the version the post holds when it is read.
 * Any other path takes no header. A post nobody holds still gets one, so its request is answered by the route.
 */
export async function versionRead(fx: Fixture, path: string): Promise<Record<string, string>> {
  const post = SENDS.exec(path)?.[1];
  if (!post) return {};
  const { rows } = await fx.admin((client) =>
    client.query("SELECT current_version_id AS id FROM app.posts WHERE id = $1", [post]),
  );
  return { "if-match": `"${rows[0]?.id ?? NO_POST}"` };
}
