import { AI_PROVIDER_KINDS, type AiProviderKind } from "@shoutory/core/ai";
import { cutByCodePoint } from "@shoutory/core/names/clean-name";
import { TEXTS as ARABIC } from "@shoutory/core/reasons/ar";
import { TEXTS as ENGLISH } from "@shoutory/core/reasons/en";
import { parseAccept } from "hono/utils/accept";
import { z } from "zod";

type MailClass = "transactional" | "marketing";

export const MAIL_LOCALES = ["en", "ar"] as const;
export type MailLocale = (typeof MAIL_LOCALES)[number];
const isMailLocale = (value: string): value is MailLocale =>
  (MAIL_LOCALES as readonly string[]).includes(value);

// A row queued before the language set was closed may hold another value: it is sent in English.
export const mailLocale = (stored: string): MailLocale => (isMailLocale(stored) ? stored : "en");

// The mail follows the language of the request that causes it: the highest-weighted one the copy exists in.
export function requestLocale(headers: Headers | undefined): MailLocale {
  for (const { type, q } of parseAccept(headers?.get("accept-language") ?? "")) {
    const primary = type.split("-")[0]?.toLowerCase() ?? "";
    if (q > 0 && isMailLocale(primary)) return primary;
  }
  return "en";
}

export interface MailTemplate {
  readonly class: MailClass;
  // A mail with no sealed link is sent as it is; its copy has no link to show.
  readonly sealedLink: boolean;
  // A mail for the client of an agency may carry the agency's sender and look; team and security mail never do.
  readonly branded: boolean;
  // A secret never goes in vars, and every schema is strict.
  readonly vars: z.ZodType;
  // Set where the mail names its workspace: the variable the sender puts the name in, read at the send.
  readonly workspaceVar?: "workspace_name" | "workspaceName";
  render(
    locale: MailLocale,
    link: string,
    vars: unknown,
  ): { readonly subject: string; readonly text: string };
}

interface Copy<V> {
  subject: (vars: V) => string;
  text: (copy: { link: string; vars: V }) => string;
}

function template<S extends z.ZodType>(spec: {
  class: MailClass;
  sealedLink?: boolean;
  branded?: boolean;
  workspaceVar?: MailTemplate["workspaceVar"];
  vars: S;
  copy: Record<MailLocale, Copy<z.infer<S>>>;
}): MailTemplate {
  return {
    class: spec.class,
    sealedLink: spec.sealedLink ?? true,
    branded: spec.branded ?? false,
    vars: spec.vars,
    ...(spec.workspaceVar === undefined ? {} : { workspaceVar: spec.workspaceVar }),
    render(locale, link, raw) {
      const vars = spec.vars.parse(raw);
      const copy = spec.copy[locale];
      return { subject: copy.subject(vars), text: copy.text({ link, vars }) };
    },
  };
}

// A user-chosen name may be written right to left inside a sentence of the other direction; isolating it
// keeps it from reordering the words around it.
// A direction mark inside the value could end the isolation early, so the value keeps none.
const isolate = (value: string) =>
  `${String.fromCodePoint(0x2068)}${value.replaceAll(/\p{Bidi_Control}/gu, "")}${String.fromCodePoint(0x2069)}`;

const ROLE_LABELS: Record<MailLocale, Record<string, string>> = {
  en: {
    owner: "Owner",
    admin: "Admin",
    editor: "Editor",
    approver: "Approver",
    viewer: "Viewer",
    member: "Member",
    billing: "Billing",
  },
  ar: {
    owner: "مالك",
    admin: "مدير",
    editor: "محرّر",
    approver: "معتمِد",
    viewer: "مشاهد",
    member: "عضو",
    billing: "الفوترة",
  },
};
// A custom role has no translation: it is shown by the name its workspace gave it, on one line, never by its key.
const roleLabel = (locale: MailLocale, key: string, name?: string) =>
  isolate(
    name === undefined
      ? ((Object.hasOwn(ROLE_LABELS[locale], key) ? ROLE_LABELS[locale][key] : undefined) ?? key)
      : name.replaceAll(/\s+/g, " ").trim(),
  );

const IGNORE = "If you did not expect this message, you can ignore it.";
const IGNORE_AR = "إن لم تكن تتوقع هذه الرسالة فيمكنك تجاهلها.";
const NO_VARS = z.strictObject({});
const reviewVars = z.strictObject({ workspaceName: z.string().max(1000).optional() });
/** The lifetime of a sign-in link, which its mail names. */
export const MAGIC_LINK_MINUTES = 15;
const INVITER_CHARS = 100;
/** The inviter's name on one line and cut by code point; a provider may have sent a long or an empty one. */
export const inviterVars = (name: string): { inviterName?: string } => {
  const line = cutByCodePoint(name.replaceAll(/\s+/g, " ").trim(), INVITER_CHARS);
  return line === "" ? {} : { inviterName: line };
};
const invitationVars = z.strictObject({
  inviterName: z
    .string()
    .min(1)
    .max(INVITER_CHARS * 2)
    .optional(),
  workspaceName: z.string().min(1).max(128),
  role: z.string().min(1).max(32),
  /** Set for a custom role, whose key is not for people to read. */
  roleName: z.string().min(1).max(128).optional(),
});

const noticeVars = z.strictObject({
  level: z.string().min(1).max(16),
  name: z.string().min(1).max(128).optional(),
  days: z.number().int().min(1).max(365).optional(),
  replacement_stopped: z.literal(true).optional(),
  // Set where a change or a removal failed, which leaves the post on the channel; absent for a send.
  operation_kind: z.enum(["edit", "delete"]).optional(),
  post_id: z.string().min(1).max(64).optional(),
  request_id: z.string().min(1).max(64).optional(),
  published: z.number().int().min(1).optional(),
  channels: z.number().int().min(1).optional(),
  step: z.number().int().min(1).max(5).optional(),
  // Ids the sender builds the link from.
  channel_id: z.string().min(1).max(64).optional(),
  endpoint_id: z.string().min(1).max(64).optional(),
  // A refused AI key: the kind of its provider, and whose key it is.
  provider: z.enum(AI_PROVIDER_KINDS).optional(),
  key_source: z.enum(["workspace", "org"]).optional(),
  workspace_name: z.string().max(1000).optional(),
});
type NoticeVars = z.infer<typeof noticeVars>;

const daysIn = (locale: MailLocale, count: number): string => {
  if (locale === "en") return count === 1 ? "1 day" : `${count} days`;
  if (count === 1) return "يوم واحد";
  return count <= 10 ? `${count} أيام` : `${count} يومًا`;
};
// The days come from the mail's own variable, else from its level (`7d`).
const daysOf = (locale: MailLocale, vars: NoticeVars): string =>
  daysIn(locale, vars.days ?? (Number.parseInt(vars.level, 10) || 1));
const channelOf = (locale: MailLocale, vars: NoticeVars): string =>
  vars.name === undefined ? (locale === "en" ? "a channel" : "قناة") : isolate(vars.name);
// The name of a feed notice is the host of its address, never the title of its items.
const feedOf = (locale: MailLocale, vars: NoticeVars): string =>
  vars.name === undefined ? (locale === "en" ? "a feed" : "مصدر") : isolate(vars.name);
// The first reminder of an unclear post carries no prefix; each later step is a reminder.
const isReminder = (vars: NoticeVars): boolean => {
  const step = /^escalation_(\d+)$/.exec(vars.level)?.[1];
  return step !== undefined && Number(step) > 0;
};

// A workspace's name on one line, cut by code point, with no control character.
const workspaceLine = (name: string | undefined): string =>
  cutByCodePoint((name ?? "").replaceAll(/[\p{Cc}\s]+/gu, " ").trim(), 128);
const WORKSPACE_IS: Record<MailLocale, string> = { en: "Workspace: ", ar: "مساحة العمل: " };
const noticeText = (locale: MailLocale, body: string, vars: NoticeVars, link: string): string => {
  const name = workspaceLine(vars.workspace_name);
  const named = name === "" ? "" : `\n${WORKSPACE_IS[locale]}${isolate(name)}`;
  return `${body}${named}\n${link === "" ? "" : `\n${link}\n`}`;
};

// A notice is a few plain sentences, the workspace's name and a link to what it is about.
function notice(spec: {
  en: { subject: (vars: NoticeVars) => string; text: (vars: NoticeVars) => string };
  ar: { subject: (vars: NoticeVars) => string; text: (vars: NoticeVars) => string };
}): MailTemplate {
  return template({
    class: "transactional",
    sealedLink: false,
    workspaceVar: "workspace_name",
    vars: noticeVars,
    copy: {
      en: {
        subject: spec.en.subject,
        text: ({ link, vars }) => noticeText("en", spec.en.text(vars), vars, link),
      },
      ar: {
        subject: spec.ar.subject,
        text: ({ link, vars }) => noticeText("ar", spec.ar.text(vars), vars, link),
      },
    },
  });
}

const REMINDER: Record<MailLocale, string> = { en: "Reminder: ", ar: "تذكير: " };
const reminderOf = (locale: MailLocale, vars: NoticeVars): string =>
  isReminder(vars) ? REMINDER[locale] : "";

// The post is named by its opening words; one with no words is only "your post".
const yourPost = (locale: MailLocale, vars: NoticeVars): string => {
  if (vars.name === undefined) return locale === "en" ? "Your post" : "منشورك";
  return locale === "en" ? `Your post “${isolate(vars.name)}”` : `منشورك «${isolate(vars.name)}»`;
};
// How far it got is said only for a post that went to more than one channel.
const onChannels = (locale: MailLocale, { published = 1, channels = 1 }: NoticeVars): string => {
  if (channels === 1) return "";
  return locale === "en"
    ? ` on ${published} of ${channels} channels`
    : ` على ${published} من أصل ${channels} من القنوات`;
};

const NOTICE_TEMPLATES = {
  post_published: notice({
    en: {
      subject: (v) => `Your post went out${onChannels("en", v)}`,
      text: (v) => `${yourPost("en", v)} went out${onChannels("en", v)}. Open the post to see each channel.`,
    },
    ar: {
      subject: (v) => `نُشر منشورك${onChannels("ar", v)}`,
      text: (v) => `نُشر ${yourPost("ar", v)}${onChannels("ar", v)}. افتح المنشور لترى حال كل قناة.`,
    },
  }),
  token_expiry: notice({
    en: {
      subject: (v) => `Access to ${channelOf("en", v)} expires in ${daysOf("en", v)}`,
      text: (v) =>
        `The connection to ${channelOf("en", v)} expires in ${daysOf("en", v)}. Reconnect it from the Channels page before then, or posts to it will wait until you do. Those whose time passes meanwhile then wait for your answer.`,
    },
    ar: {
      subject: (v) => `ينتهي الاتصال بالقناة ${channelOf("ar", v)} خلال ${daysOf("ar", v)}`,
      text: (v) =>
        `ينتهي الاتصال بالقناة ${channelOf("ar", v)} خلال ${daysOf("ar", v)}. أعد ربطها من صفحة القنوات قبل ذلك، وإلا ستنتظر المنشورات الموجّهة إليها حتى تفعل، وما يفوت موعده منها في الأثناء تنتظر قرارك.`,
    },
  }),
  reconnect_deadline: notice({
    en: {
      subject: (v) => `Reconnect ${channelOf("en", v)} within ${daysOf("en", v)}`,
      text: (v) =>
        `${channelOf("en", v)} is not connected. Its waiting posts are kept for ${daysOf("en", v)} more. Reconnect it from the Channels page: those whose time has not come then go out at their time, and those whose time passes meanwhile wait for your answer. After that they go back to your drafts.`,
    },
    ar: {
      subject: (v) => `أعد ربط القناة ${channelOf("ar", v)} خلال ${daysOf("ar", v)}`,
      text: (v) =>
        `القناة ${channelOf("ar", v)} غير متصلة. تُحفظ منشوراتها المنتظرة ${daysOf("ar", v)} أخرى. أعد ربطها من صفحة القنوات: ما لم يحن موعده يُنشر في موعده، وما يفوت موعده في الأثناء تنتظر قرارك. وبعد ذلك تعود المنشورات إلى مسوداتك.`,
    },
  }),
  approval_reminder: notice({
    en: {
      subject: () => "A post still needs your approval",
      text: () =>
        "A post is still waiting for your approval, and its publishing time is near. Open Approvals to decide.",
    },
    ar: {
      subject: () => "منشور ما زال ينتظر موافقتك",
      text: () => "ما زال منشور ينتظر موافقتك، وقد اقترب موعد نشره. افتح صفحة الموافقات واتخذ قرارك.",
    },
  }),
  channel_at_risk: notice({
    en: {
      subject: (v) => `Posts to ${channelOf("en", v)} may not go out`,
      text: (v) =>
        `The network refused our connection to ${channelOf("en", v)} at the last check, so posts to it may not go out. Open the Channels page and check it again. If it is still refused, look at the account's settings on the network, or disconnect the channel and connect it again.`,
    },
    ar: {
      subject: (v) => `قد يتعذّر النشر على القناة ${channelOf("ar", v)}`,
      text: (v) =>
        `رفضت الشبكة اتصالنا بالقناة ${channelOf("ar", v)} في آخر فحص، وقد لا تُنشر المنشورات الموجّهة إليها. افتح صفحة القنوات وافحصها مرة أخرى. وإن استمر الرفض، فراجع إعدادات الحساب على الشبكة، أو افصل القناة ثم اربطها من جديد.`,
    },
  }),
  needs_human: notice({
    en: {
      subject: (v) => `${reminderOf("en", v)}A post to ${channelOf("en", v)} needs your decision`,
      text: (v) =>
        `A post to ${channelOf("en", v)} could not be settled on its own. Open the post to see what happened and choose what comes next.`,
    },
    ar: {
      subject: (v) => `${reminderOf("ar", v)}منشور على القناة ${channelOf("ar", v)} ينتظر قرارك`,
      text: (v) =>
        `تعذّر حسم منشور على القناة ${channelOf("ar", v)} تلقائيًا. افتح المنشور لترى ما حدث واختر الخطوة التالية.`,
    },
  }),
  unverified: notice({
    en: {
      subject: (v) => `${reminderOf("en", v)}A post to ${channelOf("en", v)} is not confirmed`,
      text: (v) =>
        `We still could not confirm that a post to ${channelOf("en", v)} went out. Check the channel, then open the post and tell us what you found.`,
    },
    ar: {
      subject: (v) => `${reminderOf("ar", v)}منشور على القناة ${channelOf("ar", v)} لم يتأكد نشره`,
      text: (v) =>
        `ما زلنا لم نتمكن من التأكد من نشر منشور على القناة ${channelOf("ar", v)}. تحقّق من القناة ثم افتح المنشور وأخبرنا بما وجدته.`,
    },
  }),
  held_media: notice({
    en: {
      subject: (v) => `A post to ${channelOf("en", v)} is waiting for its media`,
      text: (v) =>
        `A post to ${channelOf("en", v)} is due. ${ENGLISH.held_media.message} ${ENGLISH.held_media.next_step}`,
    },
    ar: {
      subject: (v) => `منشور على القناة ${channelOf("ar", v)} ينتظر وسائطه`,
      text: (v) =>
        `حان موعد منشور على القناة ${channelOf("ar", v)}. ${ARABIC.held_media.message} ${ARABIC.held_media.next_step}`,
    },
  }),
  drafts_day_30: notice({
    en: {
      subject: (v) => `Posts held for ${channelOf("en", v)} are back in your drafts`,
      text: (v) =>
        `${channelOf("en", v)} was not reconnected within 30 days, so the posts waiting for it are back in your drafts. Nothing was deleted. Choose another channel, or reconnect it and schedule them again.`,
    },
    ar: {
      subject: (v) => `عادت المنشورات المنتظرة للقناة ${channelOf("ar", v)} إلى مسوداتك`,
      text: (v) =>
        `لم تُعد ربط القناة ${channelOf("ar", v)} خلال 30 يومًا، فعادت المنشورات المنتظرة لها إلى مسوداتك. لم يُحذف شيء. اختر قناة أخرى، أو أعد ربطها وجدول المنشورات من جديد.`,
    },
  }),
  feed_failing: notice({
    en: {
      subject: (v) => `The feed ${feedOf("en", v)} has stopped posting`,
      text: (v) =>
        `The feed ${feedOf("en", v)} could not be read five times in a row, or it has no connected channel or member left to post for. Open the Feeds page to see why and start it again.`,
    },
    ar: {
      subject: (v) => `توقّف المصدر ${feedOf("ar", v)} عن النشر`,
      text: (v) =>
        `تعذّرت قراءة المصدر ${feedOf("ar", v)} خمس مرات متتالية، أو لم تبقَ له قناة متصلة أو عضو ينشر باسمه. افتح صفحة المصادر لترى السبب وشغّله من جديد.`,
    },
  }),
} as const;

// The mails of the events of approvals, failed posts and failing chat targets: a subject and one plain sentence, with the
// name of the channel or target where there is one. Like a notice they carry no link.
const filled = (locale: MailLocale, text: string, vars: NoticeVars): string =>
  // A function, so a `$` in a name is never read as a pattern of the replacement.
  text.replace("{name}", () =>
    vars.name === undefined ? (locale === "en" ? "a channel" : "قناة") : isolate(vars.name),
  );
function event(en: readonly [string, string], ar: readonly [string, string]): MailTemplate {
  return notice({
    en: { subject: (v) => filled("en", en[0], v), text: (v) => filled("en", en[1], v) },
    ar: { subject: (v) => filled("ar", ar[0], v), text: (v) => filled("ar", ar[1], v) },
  });
}

// A failed send, change and removal are each told in their own words.
function byKind(send: MailTemplate, edit: MailTemplate, remove: MailTemplate): MailTemplate {
  return {
    ...send,
    render(locale, link, raw) {
      const kind = noticeVars.parse(raw).operation_kind;
      const told = kind === "edit" ? edit : kind === "delete" ? remove : send;
      return told.render(locale, link, raw);
    },
  };
}

// Late proof that also stopped a waiting replacement says so in place of the usual sentence.
function lateProof(): MailTemplate {
  const words = {
    en: [
      "A post to {name} was confirmed late",
      "A post to {name} was confirmed after its time. Open the post to see what happened.",
      "A post to {name} was confirmed after its time. The replacement was stopped, so it is not sent twice.",
    ],
    ar: [
      "تأكّد نشر منشور على القناة {name} متأخرًا",
      "تأكّد نشر منشور على القناة {name} بعد موعده. افتح المنشور لترى ما حدث.",
      "تأكّد نشر منشور على القناة {name} بعد موعده. أوقفنا النسخة البديلة حتى لا يُنشر مرتين.",
    ],
  } as const;
  const of = (locale: MailLocale) => ({
    subject: (v: NoticeVars) => filled(locale, words[locale][0], v),
    text: (v: NoticeVars) => filled(locale, words[locale][v.replacement_stopped ? 2 : 1], v),
  });
  return notice({ en: of("en"), ar: of("ar") });
}

// A customer's own server has no name of its own here: its address is not in the mail.
const AI_PROVIDER_NAMES: Record<AiProviderKind, Record<MailLocale, string>> = {
  openai: { en: "OpenAI", ar: "OpenAI" },
  anthropic: { en: "Anthropic", ar: "Anthropic" },
  groq: { en: "Groq", ar: "Groq" },
  deepseek: { en: "DeepSeek", ar: "DeepSeek" },
  openai_compatible: { en: "OpenAI-compatible server", ar: "خادم متوافق مع OpenAI" },
};

function refusedAiKey(locale: MailLocale) {
  const of = (vars: NoticeVars) => isolate(AI_PROVIDER_NAMES[vars.provider ?? "openai_compatible"][locale]);
  const words = {
    en: {
      workspace: (name: string) => `${name} refused this workspace's key`,
      org: (name: string) => `${name} refused the organization key this workspace uses`,
      body: "AI features that use it do not work. Replace the key.",
      bodyOrg: "AI features that use it do not work. Ask an organization Owner or Admin to replace it.",
    },
    ar: {
      workspace: (name: string) => `رفض ${name} مفتاح مساحة العمل هذه`,
      org: (name: string) => `رفض ${name} مفتاح المؤسسة الذي تستخدمه مساحة العمل هذه`,
      body: "لا تعمل مزايا الذكاء الاصطناعي التي تستخدم هذا المفتاح. استبدله.",
      bodyOrg:
        "لا تعمل مزايا الذكاء الاصطناعي التي تستخدم هذا المفتاح. اطلب من أحد مالكي المؤسسة أو مديريها استبداله.",
    },
  }[locale];
  return {
    subject: (vars: NoticeVars) => words[vars.key_source === "org" ? "org" : "workspace"](of(vars)),
    text: (vars: NoticeVars) => (vars.key_source === "org" ? words.bodyOrg : words.body),
  };
}

const EVENT_TEMPLATES = {
  ai_key_failing: notice({ en: refusedAiKey("en"), ar: refusedAiKey("ar") }),
  approval_requested: event(
    ["A post needs your approval", "A post is waiting for your decision. Open Approvals to review it."],
    ["منشور ينتظر موافقتك", "ينتظر منشور قرارك. افتح صفحة الموافقات لمراجعته."],
  ),
  agent_budget_request: event(
    [
      "An agent went over its daily limit",
      "An agent has a post that would go over its daily limit. Open Approvals to allow or refuse it.",
    ],
    ["تجاوز وكيل حده اليومي", "لدى وكيل منشور سيتجاوز حده اليومي. افتح صفحة الموافقات للسماح به أو رفضه."],
  ),
  approval_progress: event(
    [
      "A post is still waiting for your approval",
      "A post you may approve has not been decided yet. Open Approvals to review it.",
    ],
    ["منشور ما زال ينتظر موافقتك", "لم يُحسم بعد منشور يمكنك اعتماده. افتح صفحة الموافقات لمراجعته."],
  ),
  approval_no_approver: event(
    [
      "No one can approve a post",
      `${ENGLISH.approval_nobody_can_decide.message} ${ENGLISH.approval_nobody_can_decide.next_step}`,
    ],
    [
      "لا أحد يستطيع اعتماد منشور",
      `${ARABIC.approval_nobody_can_decide.message} ${ARABIC.approval_nobody_can_decide.next_step}`,
    ],
  ),
  approval_approved: event(
    ["Your post was approved", "A post of yours was approved. Open it to see what happens next."],
    ["اعتُمد منشورك", "اعتُمد أحد منشوراتك. افتحه لترى الخطوة التالية."],
  ),
  approval_rejected: event(
    ["Your post was rejected", "A post of yours was rejected. Open it to see why and decide what to do."],
    ["رُفض منشورك", "رُفض أحد منشوراتك. افتحه لترى السبب وتقرر ما تفعله."],
  ),
  approval_changes_requested: event(
    [
      "Changes were requested on your post",
      "Someone asked for changes to a post of yours. Open it to read them and edit the post.",
    ],
    ["طُلبت تعديلات على منشورك", "طلب أحدهم تعديلات على أحد منشوراتك. افتحه لتقرأها وتعدّل المنشور."],
  ),
  approval_undone: event(
    [
      "A decision on your post was undone",
      "A decision on a post of yours was undone. Open the post to see where it stands.",
    ],
    ["أُلغي قرار على منشورك", "أُلغي قرار على أحد منشوراتك. افتح المنشور لترى حالته."],
  ),
  approval_blocked: event(
    [
      "A post could not go out without approval",
      "A post was due but is not approved, so it did not go out. Open it to ask for approval.",
    ],
    ["تعذّر نشر منشور دون موافقة", "حان موعد منشور غير معتمد فلم يُنشر. افتحه لطلب الموافقة."],
  ),
  client_hold: event(
    [
      "A client put a post on hold",
      "A client put a post on hold. It is not sent until a member releases it. Open the post to read why.",
    ],
    ["أوقف عميل منشورًا", "أوقف عميل منشورًا، ولن يُرسل حتى يرفع أحد الأعضاء الإيقاف. افتح المنشور لترى السبب."],
  ),
  approval_grant_revoked: event(
    [
      "The approval of a post no longer holds",
      "A post you scheduled lost its approval. Open it to send it for approval again.",
    ],
    ["لم تعد الموافقة على منشور سارية", "فقد منشور جدولته الموافقة عليه. افتحه لإرساله للموافقة من جديد."],
  ),
  approval_invalidated: event(
    [
      "An approval request was closed",
      "An approval request of yours was closed because the approval policy changed. Open the post to send it again.",
    ],
    ["أُغلق طلب موافقة", "أُغلق طلب موافقة لك لأن سياسة الموافقة تغيّرت. افتح المنشور لإرساله من جديد."],
  ),
  approval_manifest_changed: event(
    [
      "A post changed after it was sent for approval",
      "What a post would publish changed after its approval was asked for. Open it to check and ask again.",
    ],
    [
      "تغيّر منشور بعد إرساله للموافقة",
      "تغيّر ما سينشره منشور بعد طلب الموافقة عليه. افتحه لتتحقق واطلب الموافقة من جديد.",
    ],
  ),
  approval_withdrawn: event(
    [
      "An approval request was withdrawn",
      "An approval request on a post you wrote or asked to change was withdrawn. Open the post to see why.",
    ],
    ["سُحب طلب موافقة", "سُحب طلب موافقة على منشور كتبته أو طلبت تغييره. افتح المنشور لترى السبب."],
  ),
  operation_failed: byKind(
    event(
      ["A post to {name} failed", "A post to {name} could not be published. Open the post to see why."],
      ["فشل منشور على القناة {name}", "تعذّر نشر منشور على القناة {name}. افتح المنشور لترى السبب."],
    ),
    event(
      [
        "A change to a post on {name} failed",
        "A change to a post on {name} could not be made, so the post is there as it was. Open the post to see why.",
      ],
      [
        "تعذّر تعديل منشور على القناة {name}",
        "تعذّر تعديل منشور على القناة {name}، وبقي على حاله. افتح المنشور لترى السبب.",
      ],
    ),
    event(
      [
        "A post on {name} was not deleted",
        "A post on {name} could not be deleted, so it is still there. Open the post to see why.",
      ],
      [
        "تعذّر حذف منشور من القناة {name}",
        "تعذّر حذف منشور من القناة {name}، ولا يزال منشورًا فيها. افتح المنشور لترى السبب.",
      ],
    ),
  ),
  operation_late_evidence: lateProof(),
  operation_missed: byKind(
    event(
      [
        "A post to {name} was missed",
        "A post to {name} was not published in time. Open the post to choose what to do.",
      ],
      [
        "فات موعد منشور على القناة {name}",
        "لم يُنشر منشور على القناة {name} في موعده. افتح المنشور لتختار ما تفعله.",
      ],
    ),
    event(
      [
        "A change to a post on {name} was not tried in time",
        "A change to a post on {name} was not tried in time, so the post is there as it was. Open the post to edit it again.",
      ],
      [
        "فات موعد تعديل منشور على القناة {name}",
        "لم نحاول تعديل منشور على القناة {name} في الوقت المحدد، فبقي على حاله. افتح المنشور لتعدّله من جديد.",
      ],
    ),
    event(
      [
        "A post on {name} was not deleted in time",
        "Deleting a post on {name} was not tried in time, so it is still there. Open the post to delete it again.",
      ],
      [
        "فات موعد حذف منشور من القناة {name}",
        "لم نحاول حذف منشور من القناة {name} في الوقت المحدد، ولا يزال منشورًا فيها. افتح المنشور لتحذفه من جديد.",
      ],
    ),
  ),
  target_failing: event(
    [
      "The chat target {name} is failing",
      "Five messages in a row to {name} could not be delivered. Open the notification settings to check the target.",
    ],
    [
      "هدف الدردشة {name} يفشل",
      "تعذّر تسليم خمس رسائل متتالية إلى {name}. افتح إعدادات الإشعارات لفحص الهدف.",
    ],
  ),
  webhook_disabled: event(
    [
      "A webhook endpoint was turned off",
      "Deliveries to a webhook endpoint kept failing, so it was turned off and no events are sent to it. Open the Webhooks page to check it.",
    ],
    [
      "أُوقفت إحدى نقاط استقبال الويبهوك",
      "تكرر إخفاق التسليم إلى إحدى نقاط استقبال الويبهوك فأُوقفت، ولا تُرسل إليها أي أحداث. افتح صفحة الويبهوك لفحصها.",
    ],
  ),
} as const;

const LINK_TEMPLATES = {
  verify_email: template({
    class: "transactional",
    vars: NO_VARS,
    copy: {
      en: {
        subject: () => "Confirm your email address",
        text: ({ link }) =>
          `An account was created with this email address. Open this link to confirm it:\n\n${link}\n\nIf you did not create an account, do not open the link.\n`,
      },
      ar: {
        subject: () => "أكّد عنوان بريدك الإلكتروني",
        text: ({ link }) =>
          `أُنشئ حساب بهذا العنوان. افتح هذا الرابط لتأكيده:\n\n${link}\n\nإن لم تنشئ حسابًا فلا تفتح الرابط.\n`,
      },
    },
  }),
  reset_password: template({
    class: "transactional",
    vars: NO_VARS,
    copy: {
      en: {
        subject: () => "Reset your password",
        text: ({ link }) => `Open this link to choose a new password:\n\n${link}\n\n${IGNORE}\n`,
      },
      ar: {
        subject: () => "إعادة تعيين كلمة المرور",
        text: ({ link }) => `افتح هذا الرابط لاختيار كلمة مرور جديدة:\n\n${link}\n\n${IGNORE_AR}\n`,
      },
    },
  }),
  choose_password: template({
    class: "transactional",
    vars: NO_VARS,
    copy: {
      en: {
        subject: () => "Choose your password",
        text: ({ link }) => `Open this link to choose your password:\n\n${link}\n\n${IGNORE}\n`,
      },
      ar: {
        subject: () => "اختر كلمة مرورك",
        text: ({ link }) => `افتح هذا الرابط لاختيار كلمة المرور:\n\n${link}\n\n${IGNORE_AR}\n`,
      },
    },
  }),
  existing_account_notice: template({
    class: "transactional",
    vars: NO_VARS,
    copy: {
      en: {
        subject: () => "You already have an account",
        text: ({ link }) =>
          `Someone tried to sign up with this address, but an account already exists. To sign in, open:\n\n${link}\n\n${IGNORE}\n`,
      },
      ar: {
        subject: () => "لديك حساب بالفعل",
        text: ({ link }) =>
          `حاول أحدهم التسجيل بهذا العنوان، لكن لهذا العنوان حسابًا بالفعل. لتسجيل الدخول افتح:\n\n${link}\n\n${IGNORE_AR}\n`,
      },
    },
  }),
  email_change_confirm: template({
    class: "transactional",
    vars: NO_VARS,
    copy: {
      en: {
        subject: () => "Confirm your new sign-in address",
        text: ({ link }) =>
          `This address was given as the new sign-in address of a Shoutory account. Sign in with the present address, open this link, then press Confirm. It works once and for one hour:\n\n${link}\n\n${IGNORE}\n`,
      },
      ar: {
        subject: () => "أكّد عنوان تسجيل الدخول الجديد",
        text: ({ link }) =>
          `أُدخل هذا العنوان ليكون عنوان تسجيل الدخول الجديد لحساب في Shoutory. سجّل الدخول بالعنوان الحالي، ثم افتح هذا الرابط واضغط تأكيد. يعمل مرة واحدة ولمدة ساعة:\n\n${link}\n\n${IGNORE_AR}\n`,
      },
    },
  }),
  email_change_asked: template({
    class: "transactional",
    vars: NO_VARS,
    copy: {
      en: {
        subject: () => "A new sign-in address was asked for",
        text: ({ link }) =>
          `Someone signed in to your Shoutory account asked to change its sign-in address. This address stays in use until the new one is confirmed. If this was not you, open this link now to choose a new password:\n\n${link}\n\nA new password cancels the change.\n`,
      },
      ar: {
        subject: () => "طُلب تغيير عنوان تسجيل الدخول",
        text: ({ link }) =>
          `طلب شخص دخل إلى حسابك في Shoutory تغيير عنوان تسجيل الدخول. يبقى هذا العنوان مستخدمًا إلى أن يُؤكَّد الجديد. إن لم تكن أنت، فافتح هذا الرابط الآن لاختيار كلمة مرور جديدة:\n\n${link}\n\nكلمة المرور الجديدة تلغي التغيير.\n`,
      },
    },
  }),
  magic_link: template({
    class: "transactional",
    vars: NO_VARS,
    copy: {
      en: {
        subject: () => "Your sign-in link",
        text: ({ link }) =>
          `Open this link in the browser where you asked for it, then press Sign in. It works once and for ${MAGIC_LINK_MINUTES} minutes. If you asked for more than one link, only the newest works:\n\n${link}\n\n${IGNORE}\n`,
      },
      ar: {
        subject: () => "رابط تسجيل الدخول",
        text: ({ link }) =>
          `افتح هذا الرابط في المتصفح الذي طلبته منه، ثم اضغط تسجيل الدخول. يعمل مرة واحدة ولمدة ${MAGIC_LINK_MINUTES} دقيقة. إن طلبت أكثر من رابط فلا يعمل إلا الأحدث:\n\n${link}\n\n${IGNORE_AR}\n`,
      },
    },
  }),
  magic_link_unknown_notice: template({
    class: "transactional",
    vars: NO_VARS,
    copy: {
      en: {
        subject: () => "No account uses this address",
        text: ({ link }) =>
          `Someone asked for a sign-in link for this address, but no account uses it, so nothing was done. To sign in to an account you already have, open:\n\n${link}\n\n${IGNORE}\n`,
      },
      ar: {
        subject: () => "لا حساب بهذا العنوان",
        text: ({ link }) =>
          `طلب أحدهم رابط تسجيل دخول لهذا العنوان، لكن لا حساب يستخدمه، فلم يُنفَّذ شيء. لتسجيل الدخول إلى حساب لديك بالفعل افتح:\n\n${link}\n\n${IGNORE_AR}\n`,
      },
    },
  }),
  signup_closed_notice: template({
    class: "transactional",
    vars: NO_VARS,
    copy: {
      en: {
        subject: () => "Sign-up is closed",
        text: ({ link }) =>
          `Someone tried to sign up with this address, but sign-up is closed on this instance. If it was you, ask the person who runs it for an invitation. To sign in to an account you already have, open:\n\n${link}\n\n${IGNORE}\n`,
      },
      ar: {
        subject: () => "التسجيل مغلق",
        text: ({ link }) =>
          `حاول أحدهم التسجيل بهذا العنوان، لكن التسجيل مغلق في هذه النسخة. إن كنت أنت فاطلب دعوة ممن يديرها. لتسجيل الدخول إلى حساب لديك بالفعل افتح:\n\n${link}\n\n${IGNORE_AR}\n`,
      },
    },
  }),
  invitation: template({
    class: "transactional",
    vars: invitationVars,
    copy: {
      en: {
        subject: ({ workspaceName }) => `You are invited to ${isolate(workspaceName)}`,
        text: ({ link, vars }) =>
          `${vars.inviterName ? `${isolate(vars.inviterName)} invited you` : "You are invited"} to join ${isolate(vars.workspaceName)} as ${roleLabel("en", vars.role, vars.roleName)}. Open this link to accept:\n\n${link}\n\n${IGNORE}\n`,
      },
      ar: {
        subject: ({ workspaceName }) => `دعوة للانضمام إلى ${isolate(workspaceName)}`,
        text: ({ link, vars }) =>
          `${vars.inviterName ? `دعاك ${isolate(vars.inviterName)}` : "دُعيت"} للانضمام إلى ${isolate(vars.workspaceName)} بدور ${roleLabel("ar", vars.role, vars.roleName)}. افتح هذا الرابط لقبول الدعوة:\n\n${link}\n\n${IGNORE_AR}\n`,
      },
    },
  }),
  portal_review: template({
    class: "transactional",
    branded: true,
    workspaceVar: "workspaceName",
    vars: reviewVars,
    copy: {
      en: {
        subject: () => "Posts are waiting for your review",
        text: ({ link, vars }) => {
          const name = workspaceLine(vars.workspaceName);
          const sent =
            name === ""
              ? "You have been sent posts to review."
              : `${isolate(name)} sent you posts to review.`;
          return `${sent} Open this link on the device you will use, then press Open. It opens once, on one device. If you lose it or open it somewhere else, the page lets you ask for a new one:\n\n${link}\n\n${IGNORE}\n`;
        },
      },
      ar: {
        subject: () => "منشورات بانتظار مراجعتك",
        text: ({ link, vars }) => {
          const name = workspaceLine(vars.workspaceName);
          const from = name === "" ? "" : ` من ${isolate(name)}`;
          return `أُرسلت إليك منشورات${from} لمراجعتها. افتح هذا الرابط على الجهاز الذي ستستخدمه، ثم اضغط فتح. يُفتح مرة واحدة وعلى جهاز واحد. إن فقدته أو فتحته في مكان آخر فتتيح لك الصفحة طلب رابط جديد:\n\n${link}\n\n${IGNORE_AR}\n`;
        },
      },
    },
  }),
  mail_test: template({
    class: "transactional",
    vars: NO_VARS,
    copy: {
      en: {
        subject: () => "Test message from Shoutory",
        text: ({ link }) =>
          `This is the test message you asked for from the admin screen. If you can read it, outgoing mail works. The screen is here:\n\n${link}\n`,
      },
      ar: {
        subject: () => "رسالة تجريبية من Shoutory",
        text: ({ link }) =>
          `هذه الرسالة التجريبية التي طلبتها من شاشة الإدارة. إن كنت تقرؤها فالبريد الصادر يعمل. الشاشة هنا:\n\n${link}\n`,
      },
    },
  }),
} as const;

// Sent when a review link is used wrongly so often that it pauses. It names no link, so a mailbox reader learns nothing
// that opens it.
const PORTAL_LINK_LOCKED = template({
  class: "transactional",
  sealedLink: false,
  vars: NO_VARS,
  copy: {
    en: {
      subject: () => "Your review link is paused",
      text: () =>
        "Someone tried your review link too many times, so it is paused for a while. If that was you, wait a little and try again, or use the page to ask for a new link. Nothing was opened.\n",
    },
    ar: {
      subject: () => "رابط المراجعة متوقف مؤقتًا",
      text: () =>
        "حاول أحدهم استخدام رابط المراجعة الخاص بك مرات كثيرة، فتوقف لبعض الوقت. إن كنت أنت فانتظر قليلًا ثم أعد المحاولة، أو اطلب رابطًا جديدًا من الصفحة. لم يُفتح شيء.\n",
    },
  },
});

/** The changes to a person's sign-in factors that they are told about by mail, and by nothing else. */
const ACCOUNT_SECURITY_EVENTS = [
  "factor_added",
  "factor_removed",
  "recovery_codes_regenerated",
  "recovery_code_used",
] as const;
export type AccountSecurityEvent = (typeof ACCOUNT_SECURITY_EVENTS)[number];

const ACCOUNT_SECURITY_COPY: Record<
  AccountSecurityEvent,
  Record<MailLocale, { subject: string; text: string }>
> = {
  factor_added: {
    en: {
      subject: "A second sign-in step was added to your account",
      text: "A second sign-in step (an authenticator code) was added to your Shoutory account, and your other sessions were signed out.",
    },
    ar: {
      subject: "أُضيفت خطوة ثانية لتسجيل الدخول إلى حسابك",
      text: "أُضيفت خطوة ثانية لتسجيل الدخول (رمز من تطبيق المصادقة) إلى حسابك في Shoutory، وأنهينا جلساتك الأخرى.",
    },
  },
  factor_removed: {
    en: {
      subject: "The second sign-in step was removed from your account",
      text: "The second sign-in step was removed from your Shoutory account. It now signs in with a password alone.",
    },
    ar: {
      subject: "أُزيلت الخطوة الثانية لتسجيل الدخول من حسابك",
      text: "أُزيلت الخطوة الثانية لتسجيل الدخول من حسابك في Shoutory، وصار الدخول بكلمة المرور وحدها.",
    },
  },
  recovery_codes_regenerated: {
    en: {
      subject: "New recovery codes were made for your account",
      text: "New recovery codes were made for your Shoutory account. The old ones no longer work.",
    },
    ar: {
      subject: "أُنشئت رموز استرداد جديدة لحسابك",
      text: "أُنشئت رموز استرداد جديدة لحسابك في Shoutory، ولم تعد الرموز القديمة تعمل.",
    },
  },
  recovery_code_used: {
    en: {
      subject: "A recovery code was used to sign in to your account",
      text: "A recovery code was used to sign in to your Shoutory account. That code cannot be used again.",
    },
    ar: {
      subject: "استُخدم رمز استرداد لتسجيل الدخول إلى حسابك",
      text: "استُخدم رمز استرداد لتسجيل الدخول إلى حسابك في Shoutory، ولا يمكن استخدام هذا الرمز مرة أخرى.",
    },
  },
};

// A mail of its own, never a bell item: the person must hear it where an intruder who holds the session cannot read it. It
// names the change in words and carries no link.
const ACCOUNT_SECURITY = template({
  class: "transactional",
  sealedLink: false,
  vars: z.strictObject({ event: z.enum(ACCOUNT_SECURITY_EVENTS) }),
  copy: {
    en: {
      subject: ({ event }) => ACCOUNT_SECURITY_COPY[event].en.subject,
      text: ({ vars }) =>
        `${ACCOUNT_SECURITY_COPY[vars.event].en.text}\n\nIf this was not you, sign in, change your password and check your sessions. Also check your API keys and connected apps: they keep working after a password change.\n`,
    },
    ar: {
      subject: ({ event }) => ACCOUNT_SECURITY_COPY[event].ar.subject,
      text: ({ vars }) =>
        `${ACCOUNT_SECURITY_COPY[vars.event].ar.text}\n\nإن لم تكن أنت، فسجّل الدخول وغيّر كلمة المرور وراجع جلساتك، ثم ألغِ أي مفتاح API أو تطبيق متصل لا تعرفه، لأنها تظل تعمل بعد تغيير كلمة المرور.\n`,
    },
  },
});

// Goes to the address that was left, so it carries no link.
const EMAIL_CHANGE_DONE = template({
  class: "transactional",
  sealedLink: false,
  vars: NO_VARS,
  copy: {
    en: {
      subject: () => "Your sign-in address was changed",
      text: () =>
        "The sign-in address of your Shoutory account was changed, so this address no longer signs in to it. If this was not you, ask the person who runs this instance for help.\n",
    },
    ar: {
      subject: () => "تغيّر عنوان تسجيل الدخول",
      text: () =>
        "تغيّر عنوان تسجيل الدخول لحسابك في Shoutory، ولم يعد هذا العنوان يدخل إليه. إن لم تكن أنت، فاطلب المساعدة ممن يدير هذه النسخة.\n",
    },
  },
});

// Sent when the operator's command turns a person's second factor off.
const SECOND_FACTOR_ENDED = template({
  class: "transactional",
  sealedLink: false,
  vars: NO_VARS,
  copy: {
    en: {
      subject: () => "Two-step verification was turned off",
      text: () =>
        "The operator of this server turned off two-step verification for your account and signed you out everywhere. Sign in as before, then set it up again from your profile. If you did not ask for this, contact the operator now.\n",
    },
    ar: {
      subject: () => "أُوقف التحقق بخطوتين",
      text: () =>
        "أوقف مشغّل هذا الخادم التحقق بخطوتين في حسابك، وسُجِّل خروجك من كل الأجهزة. سجّل الدخول كالمعتاد، ثم أعِد إعداده من ملفك الشخصي. إذا لم تطلب ذلك، فتواصل مع المشغّل فورًا.\n",
    },
  },
});

// The two company sign-in mails every Owner of an organization gets; they name the change in words and carry no link.
const ssoNotice = (copy: Record<MailLocale, { subject: string; text: string }>) =>
  template({
    class: "transactional",
    sealedLink: false,
    vars: z.strictObject({}),
    copy: {
      en: { subject: () => copy.en.subject, text: () => `${copy.en.text}\n` },
      ar: { subject: () => copy.ar.subject, text: () => `${copy.ar.text}\n` },
    },
  });

const SSO_NOTICES = {
  sso_enforcement_dropped: ssoNotice({
    en: {
      subject: "Company sign-in is no longer required for a domain",
      text: "A domain of your organization could not be verified again, so company sign-in is no longer required for it. People on that domain can sign in with a password or a link until an Owner verifies the domain and turns the requirement on again.",
    },
    ar: {
      subject: "لم يعد تسجيل الدخول بحساب الشركة مطلوبًا لأحد النطاقات",
      text: "تعذّر التحقق من أحد نطاقات مؤسستك مرة أخرى، لذلك لم يعد تسجيل الدخول بحساب الشركة مطلوبًا له. يستطيع أصحاب ذلك النطاق الدخول بكلمة مرور أو برابط إلى أن يتحقق مالك من النطاق ويفعّل الشرط من جديد.",
    },
  }),
  sso_break_glass_used: ssoNotice({
    en: {
      subject: "An emergency Owner signed in with a password",
      text: "An emergency Owner of your organization signed in with a password instead of the company sign-in. If you did not expect this, review the sign-in settings of the organization.",
    },
    ar: {
      subject: "دخل مالك الطوارئ بكلمة مرور",
      text: "دخل أحد ملّاك الطوارئ في مؤسستك بكلمة مرور بدلًا من تسجيل الدخول بحساب الشركة. إن لم تكن تتوقع ذلك فراجع إعدادات تسجيل الدخول في المؤسسة.",
    },
  }),
} as const;

const digestVars = z.strictObject({
  total: z.number().int().min(1).max(100_000),
  groups: z.record(z.string().regex(/^[a-z_]{1,32}$/), z.number().int().min(1).max(100_000)),
});

// The order is the one the screen lists the groups in; a group this list does not know is left out of the lines
// and stays in the total.
const DIGEST_GROUPS: Record<MailLocale, ReadonlyArray<readonly [string, string]>> = {
  en: [
    ["approval_requests", "Approval requests"],
    ["approval_results", "Approval results"],
    ["published", "Posts that went out"],
    ["post_failed", "Posts that failed"],
    ["post_missed", "Posts that were missed"],
    ["post_held", "Posts held back"],
    ["needs_check", "Items that need a check"],
    ["channel_access", "Channel access"],
    ["feed_stopped", "Feeds that stopped"],
    ["webhooks", "Webhooks"],
    ["ai_key", "AI key problems"],
  ],
  ar: [
    ["approval_requests", "طلبات الموافقة"],
    ["approval_results", "نتائج الموافقة"],
    ["published", "منشورات نُشرت"],
    ["post_failed", "منشورات فشل نشرها"],
    ["post_missed", "منشورات فاتها موعدها"],
    ["post_held", "منشورات محتجزة"],
    ["needs_check", "عناصر تحتاج إلى مراجعة"],
    ["channel_access", "الوصول إلى القنوات"],
    ["feed_stopped", "مصادر توقفت"],
    ["webhooks", "الويبهوك"],
    ["ai_key", "مشاكل مفتاح الذكاء الاصطناعي"],
  ],
};

/** The lines of a digest: one per event group that has notifications, in the screen's order. Empty when none. */
export function digestLines(locale: MailLocale, vars: z.infer<typeof digestVars>): string[] {
  return DIGEST_GROUPS[locale].flatMap(([group, label]) => {
    const count = vars.groups[group];
    return count === undefined ? [] : [`${label}: ${count}`];
  });
}

// Transactional with no sealed link and no unsubscribe header: it is queued by its own definer, never by a caller.
const DIGEST = template({
  class: "transactional",
  sealedLink: false,
  vars: digestVars,
  copy: {
    en: {
      subject: ({ total }) =>
        total === 1 ? "Your Shoutory digest: 1 update" : `Your Shoutory digest: ${total} updates`,
      text: ({ vars }) =>
        `Here is what happened since your last digest.\n\n${digestLines("en", vars).join("\n")}\n\nOpen the notification centre to see each one.\n`,
    },
    ar: {
      subject: ({ total }) =>
        total === 1 ? "ملخصك من شاوتوري: تحديث واحد" : `ملخصك من شاوتوري: ${total} تحديثات`,
      text: ({ vars }) =>
        `هذا ما حدث منذ ملخصك الأخير.\n\n${digestLines("ar", vars).join("\n")}\n\nافتح مركز الإشعارات لترى كل واحد منها.\n`,
    },
  },
});

export const TEMPLATES = {
  ...LINK_TEMPLATES,
  ...NOTICE_TEMPLATES,
  ...EVENT_TEMPLATES,
  digest: DIGEST,
  portal_link_locked: PORTAL_LINK_LOCKED,
  account_security: ACCOUNT_SECURITY,
  email_change_done: EMAIL_CHANGE_DONE,
  second_factor_ended: SECOND_FACTOR_ENDED,
  ...SSO_NOTICES,
} as const;

// The templates that carry a sealed link; the notices have none and are queued by their own definer.
export type TemplateName = keyof typeof LINK_TEMPLATES;
export const TEMPLATE_NAMES = Object.keys(LINK_TEMPLATES) as [TemplateName, ...TemplateName[]];
// What `enqueueMail` queues: the link templates, and the link-free mail the portal API and the sign-in handlers queue
// themselves.
export const QUEUED_TEMPLATE_NAMES = [
  ...TEMPLATE_NAMES,
  "portal_link_locked",
  "account_security",
  "email_change_done",
  "second_factor_ended",
  "sso_enforcement_dropped",
  "sso_break_glass_used",
] as const;
