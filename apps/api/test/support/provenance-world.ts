import { createHash, randomUUID } from "node:crypto";
import { expect } from "vitest";
import type { McpWorld } from "./mcp-world.js";
import { dataOf, idem, postsPath, send, type User, variantOf } from "./public-posts-world.js";

// Posts that carry the mark, and the accepted AI answers behind it, planted for the tests of every road a version takes.
export interface Mark {
  level: "some" | "full";
  generation_ids: string[];
}
export const markOfId = (id: string, level: Mark["level"] = "full"): Mark => ({
  level,
  generation_ids: [id],
});

export interface Made {
  post: string;
  version: string;
}

export const editorHeaders = (w: McpWorld) => ({ cookie: w.editor.cookie, ...idem() });
export const ifMatch = (w: McpWorld, version: string, who: User = w.editor) => ({
  cookie: who.cookie,
  "if-match": `"${version}"`,
});

export async function createPost(w: McpWorld, variants: object[]): Promise<Made> {
  const answer = await send(w, "POST", postsPath(w.wsA), {
    headers: editorHeaders(w),
    body: { draft: { variants } },
  });
  expect(answer.status).toBe(201);
  const data = await dataOf(answer);
  return { post: data.id as string, version: data.version_id as string };
}

/**
 * Writes the mark into the current version of a post by plain SQL, on the targets named, and into the variant's column
 * where the column exists. No generation row is made, so this is a post whose answers are gone.
 */
export async function plantMark(w: McpWorld, post: string, mark: Mark, channels: string[]): Promise<void> {
  await w.fx.admin(async (client) => {
    for (const channel of channels) {
      await client.query(
        `UPDATE app.post_versions AS v SET snapshot = jsonb_set(v.snapshot,
           ARRAY['draft', 'variants', (e.ord - 1)::text, 'ai_assisted'], $3::jsonb)
         FROM app.posts AS p, app.post_versions AS s,
           jsonb_array_elements(s.snapshot -> 'draft' -> 'variants') WITH ORDINALITY AS e (value, ord)
         WHERE p.id = $1 AND v.id = p.current_version_id AND s.id = v.id AND e.value ->> 'channel_id' = $2`,
        [post, channel, JSON.stringify(mark)],
      );
    }
    const column = await client.query(
      `SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'app' AND table_name = 'post_variants' AND column_name = 'ai_assisted'`,
    );
    if (column.rows.length > 0) {
      await client.query(
        "UPDATE app.post_variants SET ai_assisted = $2::jsonb WHERE post_id = $1 AND channel_id = ANY ($3::uuid[])",
        [post, JSON.stringify(mark), channels],
      );
    }
  });
}

export async function markedPost(
  w: McpWorld,
  o: { text?: string; channels?: string[] } = {},
): Promise<Made & { mark: Mark }> {
  const channels = o.channels ?? [w.channel];
  const made = await createPost(
    w,
    channels.map((channel) => variantOf(channel, o.text ?? "hello")),
  );
  const mark = markOfId(randomUUID());
  await plantMark(w, made.post, mark, channels);
  return { ...made, mark };
}

/** The mark of each target of the current version, in the recorded draft and on the variant, in channel order. */
export async function marksOf(w: McpWorld, post: string) {
  return w.fx.admin(async (client) => {
    const recorded = await client.query(
      `SELECT e.value -> 'ai_assisted' AS mark FROM app.posts AS p
         JOIN app.post_versions AS v ON v.id = p.current_version_id,
         jsonb_array_elements(v.snapshot -> 'draft' -> 'variants') AS e (value)
       WHERE p.id = $1 ORDER BY e.value ->> 'channel_id'`,
      [post],
    );
    const stored = await client.query(
      `SELECT to_jsonb(s) -> 'ai_assisted' AS mark FROM app.post_variants AS s
       WHERE s.post_id = $1 ORDER BY s.channel_id::text`,
      [post],
    );
    return {
      recorded: recorded.rows.map((row) => row.mark ?? null),
      stored: stored.rows.map((row) => row.mark ?? null),
    };
  });
}

export const marked = (...marks: (Mark | null)[]) => ({ recorded: marks, stored: marks });

/** An accepted answer of one person in one workspace, with the AI call it came from. */
export async function seedAnswer(
  w: McpWorld,
  text: string,
  // `accepted` is false where the call that says the person took the answer never arrived.
  o: { workspace?: string; person?: User; accepted?: boolean } = {},
): Promise<string> {
  const workspace = o.workspace ?? w.wsA;
  const person = o.person ?? w.editor;
  const id = randomUUID();
  const call = randomUUID();
  await w.fx.admin(async (client) => {
    await client.query(
      `INSERT INTO app.ai_calls (id, organization_id, workspace_id, key_source, principal_id, purpose, provider_kind,
         model, day, state, reserved_credits, lease_until)
       SELECT $1, organization_id, id, 'workspace', $3, 'rewrite', 'openai', 'model-1', current_date, 'booked', 0, now()
       FROM app.workspaces WHERE id = $2`,
      [call, workspace, person.id],
    );
    await client.query(
      `INSERT INTO app.ai_generations (id, workspace_id, principal_id, ai_call_id, purpose, client_request_id,
         prompt_hash, output, accepted, accepted_by)
       VALUES ($1, $2, $3, $4, 'rewrite', $5, $6, $7, $8, CASE WHEN $8::boolean THEN $3::uuid END)`,
      [
        id,
        workspace,
        person.id,
        call,
        randomUUID(),
        createHash("sha256").update(text).digest(),
        text,
        o.accepted ?? true,
      ],
    );
  });
  return id;
}
