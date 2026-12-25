import type { AttentionEvent } from "../events/catalog.js";

// The Shoutory pages that fix a problem, relative to a workspace.
export const FIX_PAGES = ["channels", "queues", "posts"] as const;
type FixPage = (typeof FIX_PAGES)[number];

interface Reason {
  readonly event: AttentionEvent;
  readonly message: { readonly en: string; readonly ar: string };
  readonly next_step: { readonly en: string; readonly ar: string };
  readonly fix: FixPage;
}

export const REASONS = {
  channel_token_expiring: {
    event: "channel.token_expiring",
    message: {
      en: "A channel's connection ends within 7 days and cannot renew itself.",
      ar: "ينتهي ربط إحدى القنوات خلال 7 أيام ولا يمكنه التجديد تلقائيًا.",
    },
    next_step: {
      en: "Reconnect the channel before it ends.",
      ar: "أعد ربط القناة قبل أن ينتهي.",
    },
    fix: "channels",
  },
  channel_needs_reconnect: {
    event: "channel.needs_reconnect",
    message: {
      en: "A channel lost its connection and posts to it are on hold.",
      ar: "فقدت إحدى القنوات ربطها وأصبحت المنشورات الموجهة إليها معلّقة.",
    },
    next_step: {
      en: "Reconnect the channel.",
      ar: "أعد ربط القناة.",
    },
    fix: "channels",
  },
  queue_day_empty: {
    event: "queue.day_empty",
    message: {
      en: "A day in the next 7 has queue slots but no scheduled post.",
      ar: "يوم ضمن الأيام السبعة القادمة فيه مواعيد في الطابور بلا منشور مجدول.",
    },
    next_step: {
      en: "Schedule a post for that day or add it to the queue.",
      ar: "جدول منشورًا لذلك اليوم أو أضفه إلى الطابور.",
    },
    fix: "queues",
  },
  approval_waiting_overdue: {
    event: "approval.waiting_overdue",
    message: {
      en: "A post has waited for approval for more than 24 hours.",
      ar: "ينتظر منشور الموافقة منذ أكثر من 24 ساعة.",
    },
    next_step: {
      en: "Ask an approver to decide it.",
      ar: "اطلب من المعتمِد أن يبتّ فيه.",
    },
    fix: "posts",
  },
  approval_nobody_can_decide: {
    event: "approval.nobody_can_decide",
    message: {
      en: "Nobody can approve a post.",
      ar: "لا أحد يستطيع الموافقة على أحد المنشورات.",
    },
    next_step: {
      en: "Check the approval policy, then send it again.",
      ar: "راجع سياسة الموافقة ثم أعد إرسال المنشور.",
    },
    fix: "posts",
  },
  post_needs_a_person: {
    event: "post.needs_a_person",
    message: {
      en: "A post failed or needs a person to decide what happens next.",
      ar: "فشل منشور أو يحتاج إلى شخص يقرر ما يلزم.",
    },
    next_step: {
      en: "Open the post and choose what to do.",
      ar: "افتح المنشور واختر ما تريد فعله.",
    },
    fix: "posts",
  },
} as const satisfies Record<string, Reason>;
export type ReasonCode = keyof typeof REASONS;

const BY_EVENT = new Map<AttentionEvent, ReasonCode>(
  (Object.entries(REASONS) as [ReasonCode, Reason][]).map(([code, reason]) => [reason.event, code]),
);

export function reasonOf(event: AttentionEvent): ReasonCode {
  const code = BY_EVENT.get(event);
  if (code === undefined) throw new Error(`no reason for the event ${event}`);
  return code;
}
