import type { RequestAnswer } from "@shoutory/core/approval/view-model";
import { json, roleOf } from "./app";
import { type Call, stubComposerApi } from "./composer-api";

// The approval screens' answers: one inbox row, one request in full, and a stub that routes by method and path.
export const REQ = (n: number) => `0190a000-0000-7000-8000-00000000b${String(n).padStart(3, "0")}`;
const POST = "0190a000-0000-7000-8000-00000000a001";
const CHANNEL = "0190a000-0000-7000-8000-0000000000d1";
const MEDIUM = "0190a000-0000-7000-8000-0000000000f1";

export const inboxRow = (n: number, change: Record<string, unknown> = {}) => ({
  request_id: REQ(n),
  post_id: POST,
  kind: "publish",
  version_no: 2,
  current_step: 1,
  step_count: 2,
  due_at: "2099-06-01T06:00:00.000Z",
  stale: false,
  created_at: "2026-12-01T09:00:00.000Z",
  preview: `Post number ${n}`,
  channels: ["Studio"],
  thumb_media_id: null,
  ...change,
});

export const inboxPage = (rows: unknown[], next: string | null = null) =>
  json({ data: { items: rows, next_cursor: next } });

export const requestView = (change: Record<string, unknown> = {}) => ({ ...REQUEST, ...change });

const REQUEST = {
  request_id: REQ(1),
  post_id: POST,
  kind: "publish",
  state: "open",
  closed_reason: null,
  version_id: "0190a000-0000-7000-8000-0000000007c2",
  version_no: 2,
  current_step: 1,
  cycle: 1,
  created_at: "2026-12-01T09:00:00.000Z",
  stale: false,
  successor_request_id: null,
  successor_version_no: null,
  steps: [
    {
      step_no: 1,
      kind: "members",
      role_key: null,
      role_label: null,
      min_approvals: 1,
      approvals: 0,
      approvers: [
        { name: "Mona", former_member: false },
        { name: null, former_member: true },
      ],
      contacts: [],
      live_grant: null,
    },
  ],
  lateness_tolerance_minutes: 120,
  decisions: [],
  can_decide: true,
  decide_reason: null,
  undo_until: null,
  can_withdraw: false,
  variants: [
    {
      variant_id: "0190a000-0000-7000-8000-00000000e001",
      channel: { id: CHANNEL, display_name: "Studio", handle: "@studio" },
      locale: null,
      post_type: "image",
      text: "Hello world",
      text_is_draft: true,
      parts: [],
      settings: [
        { key: "first_comment", value: "yes", source: "set" },
        { key: "link_preview", value: true, source: "default" },
      ],
      media: [{ media_id: MEDIUM, alt_text: "a chart", crop: null }],
      schedule: {
        local_due: "2099-06-01T09:00:00",
        due_tz: "Africa/Cairo",
        due_at: "2099-06-01T06:00:00.000Z",
      },
    },
  ],
} satisfies RequestAnswer;

interface Setup {
  role?: string;
  workspaces?: () => Response;
  answer?: (call: Call) => Response | Promise<Response> | undefined;
}

/** Answers what the test names and leaves the rest to the shell's own stubs. */
export function stubApprovalApi(setup: Setup = {}) {
  return stubComposerApi({
    workspaces: setup.workspaces ?? roleOf(setup.role ?? "approver"),
    ...(setup.answer ? { answer: setup.answer } : {}),
  });
}
