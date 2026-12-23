const { call, inWorkspace, keyOf, segment } = require("./lib/request");

const field = (key, label, extra = {}) => ({ key, label, required: true, ...extra });
const REPEAT = field("repeat_key", "Repeat key", {
  required: false,
  helpText: "A step with the same input does nothing new. Change this to do it a second time.",
});

/** A write whose key is made of the step and its whole input, so a retried or replayed step writes once. */
function write(z, bundle, path, body) {
  const full = inWorkspace(z, bundle, path);
  const key = keyOf(full, body, bundle.inputData.repeat_key ?? "");
  return call(z, bundle, { method: "POST", path: full, body, key });
}

const postPath = (z, bundle, step) => `/posts/${segment(z, bundle.inputData.post_id, "Post ID")}/${step}`;

const create = (key, noun, label, description, inputFields, perform, sample) => ({
  key,
  noun,
  display: { label, description },
  operation: { inputFields: [...inputFields, REPEAT], perform, sample },
});

const draft = (z, bundle) => {
  const variant = {
    channel_id: bundle.inputData.channel_id,
    locale: null,
    post_type: "text",
    text: bundle.inputData.text,
    parts: [],
    settings: {},
    media: [],
  };
  return write(z, bundle, "/posts", { draft: { variants: [variant] } });
};

const schedule = (z, bundle) => {
  const { local_due, due_tz } = bundle.inputData;
  return write(z, bundle, postPath(z, bundle, "schedule"), { local_due, due_tz });
};

const publish = (z, bundle) => write(z, bundle, postPath(z, bundle, "publish"), {});

const resume = (z, bundle) =>
  write(z, bundle, postPath(z, bundle, "resume"), { channel_id: bundle.inputData.channel_id });

const POST_ID = field("post_id", "Post ID");
const CHANNEL_ID = field("channel_id", "Channel ID");

module.exports = {
  create_draft: create(
    "create_draft",
    "Draft",
    "Create Draft",
    "Creates a draft post.",
    [CHANNEL_ID, field("text", "Text", { type: "text" })],
    draft,
    { id: "0199f0c0-0000-7000-8000-000000000001", state: "draft" },
  ),
  schedule_post: create(
    "schedule_post",
    "Post",
    "Schedule Post",
    "Schedules a draft.",
    [
      POST_ID,
      field("local_due", "Time", { helpText: "The wall time, such as 2027-01-05T09:00" }),
      field("due_tz", "Time zone", { default: "UTC", helpText: "Such as Europe/Berlin" }),
    ],
    schedule,
    { post_id: "0199f0c0-0000-7000-8000-000000000001", outcome: "scheduled" },
  ),
  publish_post: create(
    "publish_post",
    "Post",
    "Publish Post",
    "Publishes a post at once. The key must be allowed to.",
    [POST_ID],
    publish,
    { post_id: "0199f0c0-0000-7000-8000-000000000001", outcome: "scheduled" },
  ),
  resume_thread: create(
    "resume_thread",
    "Thread",
    "Resume Thread",
    "Continues a thread that was only partly published.",
    [POST_ID, CHANNEL_ID],
    resume,
    { post_id: "0199f0c0-0000-7000-8000-000000000001", outcome: "resumed" },
  ),
};
