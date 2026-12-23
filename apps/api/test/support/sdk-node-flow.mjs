// Creates a post, schedules it and reads its status with the built Node client, as a program that installed it would.
import { Shoutory } from "../../../../packages/sdk-node/dist/index.js";

const { SHOUTORY_SERVER, SHOUTORY_API_KEY, SHOUTORY_WORKSPACE, SHOUTORY_CHANNEL } = process.env;
const client = new Shoutory({ server: SHOUTORY_SERVER, apiKey: SHOUTORY_API_KEY });
const workspace_id = SHOUTORY_WORKSPACE;

const variant = {
  channel_id: SHOUTORY_CHANNEL,
  locale: null,
  post_type: "text",
  text: "hello from the Node SDK",
  parts: [],
  settings: {},
  media: [],
};
const created = await client.createPost({ workspace_id, body: { draft: { variants: [variant] } } });
const post_id = created.data.id;
const scheduled = await client.schedulePost({
  workspace_id,
  post_id,
  body: { local_due: "2099-01-05T09:00", due_tz: "UTC" },
});
const found = await client.getPost({ workspace_id, post_id });
process.stdout.write(
  JSON.stringify({ post: post_id, outcome: scheduled.data.outcome, state: found.data.state }),
);
