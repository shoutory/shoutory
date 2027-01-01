import { TEXTS as ARABIC } from "@shoutory/core/reasons/ar";
import { TEXTS as ENGLISH } from "@shoutory/core/reasons/en";
import { describe, expect, it } from "vitest";
import { MAGIC_LINK_SECONDS } from "../auth/magic-link.js";
import { digestLines, mailLocale, requestLocale, TEMPLATE_NAMES, TEMPLATES } from "./templates.js";

const LINK = "https://app.example.test/auth/verify#token=copy-1";
const FSI = String.fromCodePoint(0x2068);
const PDI = String.fromCodePoint(0x2069);
const varsOf = (name: string) =>
  name === "invitation" ? { workspaceName: "Copy Room 1", role: "editor" } : {};

describe("the account security mail", () => {
  it.each([
    ["en", "API keys and connected apps"],
    ["ar", "أي مفتاح API أو تطبيق متصل"],
  ] as const)("in %s names what keeps working after a password change", (locale, words) => {
    const { text } = TEMPLATES.account_security.render(locale, "", { event: "factor_added" });
    expect(text).toContain(words);
  });
});

describe("verify_email copy", () => {
  it("says an account was created with this address and not to open the link otherwise", () => {
    const { text } = TEMPLATES.verify_email.render("en", LINK, {});
    expect(text).toContain("An account was created with this email address");
    expect(text).toContain("do not open the link");
  });
});

// A name a user may choose: markup, a line break and both directions of writing.
const WORKSPACE = "Copy <Room>\n& غرفة";
const SHOWN = `${FSI}Copy <Room> & غرفة${PDI}`;
const POST_MAILS = [
  "post_published",
  "needs_human",
  "unverified",
  "held_media",
  "operation_failed",
  "operation_late_evidence",
  "operation_missed",
  "approval_approved",
  "approval_rejected",
  "approval_changes_requested",
  "approval_undone",
  "approval_blocked",
  "client_hold",
  "approval_grant_revoked",
  "approval_invalidated",
  "approval_manifest_changed",
  "approval_withdrawn",
] as const;
const REQUEST_MAILS = [
  "approval_requested",
  "agent_budget_request",
  "approval_progress",
  "approval_reminder",
] as const;
const noticeOf = { level: "7d", workspace_name: WORKSPACE };

describe("a notice mail", () => {
  it.each([...POST_MAILS, ...REQUEST_MAILS])("%s names the workspace and carries the link", (name) => {
    for (const locale of ["en", "ar"] as const) {
      const { subject, text } = TEMPLATES[name].render(locale, LINK, noticeOf);
      expect(`${subject}\n${text}`).toContain(SHOWN);
      expect(text).toContain(`\n${LINK}\n`);
    }
  });

  it.each([
    ["en", /try again/i],
    ["ar", /حاول من جديد/],
  ] as const)("of a failed send in %s offers no retry the app does not have", (locale, retry) => {
    // Without a workspace name, as a row queued before it was added.
    const { text } = TEMPLATES.operation_failed.render(locale, LINK, { level: "failed" });
    expect(text).not.toMatch(retry);
  });

  it.each(["en", "ar"] as const)("to a client for review names the workspace in %s", (locale) => {
    const { subject, text } = TEMPLATES.portal_review.render(locale, LINK, { workspaceName: WORKSPACE });
    expect(`${subject}\n${text}`).toContain(SHOWN);
    expect(text).toContain(`\n${LINK}\n`);
  });
});

describe("the withdrawn approval mail", () => {
  // It reaches the writer and whoever asked for the change, so it cannot call the post theirs.
  it.each([
    ["en", "on a post you wrote or asked to change"],
    ["ar", "على منشور كتبته أو طلبت تغييره"],
  ] as const)("is true for both readers in %s", (locale, words) => {
    const { text } = TEMPLATES.approval_withdrawn.render(locale, LINK, { level: "withdrawn" });
    expect(text).toContain(words);
  });
});

describe("the refused AI key mail", () => {
  it.each([
    [
      "en",
      "workspace",
      "refused this workspace's key",
      "AI features that use it do not work. Replace the key.",
    ],
    [
      "en",
      "org",
      "refused the organization key this workspace uses",
      "AI features that use it do not work. Ask an organization Owner or Admin to replace it.",
    ],
    [
      "ar",
      "workspace",
      "مفتاح مساحة العمل هذه",
      "لا تعمل مزايا الذكاء الاصطناعي التي تستخدم هذا المفتاح. استبدله.",
    ],
    [
      "ar",
      "org",
      "مفتاح المؤسسة الذي تستخدمه مساحة العمل هذه",
      "لا تعمل مزايا الذكاء الاصطناعي التي تستخدم هذا المفتاح. اطلب من أحد مالكي المؤسسة أو مديريها استبداله.",
    ],
  ] as const)("%s says whose key it is and what to do, for the %s key", (locale, source, title, body) => {
    const vars = { level: "attention", provider: "openai", key_source: source };
    const { subject, text } = TEMPLATES.ai_key_failing.render(locale, "", vars);
    expect(subject).toContain("OpenAI");
    expect(subject).toContain(title);
    // The verb of a provider's name is masculine in Arabic.
    if (locale === "ar") expect(subject).toMatch(/^رفض /);
    expect(text).toContain(body);
  });
});

describe("the digest mail", () => {
  const vars = { total: 5, groups: { post_failed: 2, approval_requests: 3 } };

  it.each([
    ["en", ["Approval requests: 3", "Posts that failed: 2"]],
    ["ar", ["طلبات الموافقة: 3", "منشورات فشل نشرها: 2"]],
  ] as const)("lists the groups that have notifications in the screen's order in %s", (locale, lines) => {
    expect(digestLines(locale, vars)).toEqual(lines);
  });

  it("lists nothing when no group is known", () => {
    expect(digestLines("en", { total: 1, groups: { unknown_group: 1 } })).toEqual([]);
  });

  it.each([
    ["en", 1, "Your Shoutory digest: 1 update"],
    ["en", 5, "Your Shoutory digest: 5 updates"],
    ["ar", 1, "ملخصك من شاوتوري: تحديث واحد"],
    ["ar", 5, "ملخصك من شاوتوري: 5 تحديثات"],
  ] as const)("the subject in %s for %i of them is %s", (locale, total, expected) => {
    expect(TEMPLATES.digest.render(locale, "", { total, groups: { post_failed: total } }).subject).toBe(
      expected,
    );
  });
});

describe("the sign-in link mails", () => {
  it.each([
    ["en", "minutes", "newest"],
    ["ar", "دقيقة", "الأحدث"],
  ] as const)("magic_link in %s names the link's lifetime and the newest link", (locale, unit, newest) => {
    const { text } = TEMPLATES.magic_link.render(locale, LINK, {});
    expect(text).toContain(`${MAGIC_LINK_SECONDS / 60} ${unit}`);
    expect(text).toContain(newest);
  });

  it("the unknown-address notice says no account uses the address and nothing was done", () => {
    const { text } = TEMPLATES.magic_link_unknown_notice.render("en", LINK, {});
    expect(text).toContain("no account");
    expect(text).toContain("nothing was done");
  });
});

describe("the Arabic copy", () => {
  it.each(TEMPLATE_NAMES)(
    "%s is its own text and keeps the link on its own line and every variable",
    (name) => {
      const en = TEMPLATES[name].render("en", LINK, varsOf(name));
      const ar = TEMPLATES[name].render("ar", LINK, varsOf(name));
      expect(ar.subject.length).toBeGreaterThan(0);
      expect([ar.subject === en.subject, ar.text === en.text]).toEqual([false, false]);
      expect(ar.text).toContain(`\n${LINK}\n`);
      expect(ar.text).toMatch(/\p{Script=Arabic}/u);
      // The role is shown as its label, which the invitation table checks.
      if (name === "invitation")
        expect([ar.subject, ar.text].every((part) => part.includes("Copy Room 1"))).toBe(true);
    },
  );
});

const VARS = { name: "Shop Page 1", days: 7 };

// The channel still reads as connected, so the way out starts with a disconnect.
it("channel_at_risk says to check again, then the account's settings or a new connection", () => {
  const vars = { name: "Shop Page 1", level: "e1" };
  expect(TEMPLATES.channel_at_risk.render("en", "", vars).text).toContain(
    "or disconnect the channel and connect it again",
  );
  expect(TEMPLATES.channel_at_risk.render("ar", "", vars).text).toContain("افصل القناة ثم اربطها من جديد");
});

describe("the notice mail copy", () => {
  // [template, the level of its mail, the words that must differ in meaning between the levels]
  const CASES = [
    ["token_expiry", "7d"],
    ["reconnect_deadline", "7d"],
    ["channel_at_risk", "e1"],
    ["post_published", "d1798000000"],
    ["needs_human", "escalation_0"],
    ["unverified", "escalation_2"],
    ["held_media", "held"],
    ["drafts_day_30", "30d"],
    ["feed_failing", "s0"],
  ] as const;

  it.each(CASES)("%s is its own text in both languages, has no link and names the channel", (name, level) => {
    const vars = { ...VARS, level };
    const en = TEMPLATES[name].render("en", "", vars);
    const ar = TEMPLATES[name].render("ar", "", vars);
    expect(TEMPLATES[name].sealedLink).toBe(false);
    expect([ar.subject === en.subject, ar.text === en.text]).toEqual([false, false]);
    expect(`${ar.subject}${ar.text}`).toMatch(/\p{Script=Arabic}/u);
    expect(`${en.subject}${en.text}`).not.toMatch(/\p{Script=Arabic}/u);
    for (const part of [en.subject, en.text, ar.subject, ar.text]) expect(part).not.toMatch(/https?:/);
    for (const text of [en.text, ar.text]) expect(text).toContain(`${FSI}Shop Page 1${PDI}`);
    expect(en.subject).not.toMatch(/^\p{Bidi_Control}/u);
  });

  it.each([
    ["token_expiry", 14, "14 days", "14 يومًا"],
    ["token_expiry", 1, "1 day", "يوم واحد"],
    ["reconnect_deadline", 7, "7 days", "7 أيام"],
    ["reconnect_deadline", 30, "30 days", "30 يومًا"],
  ] as const)("%s with %i days says the number in both languages", (name, days, en, ar) => {
    const vars = { name: "Shop Page 1", days, level: `${days}d` };
    expect(TEMPLATES[name].render("en", "", vars).text).toContain(en);
    expect(TEMPLATES[name].render("ar", "", vars).text).toContain(ar);
  });

  it.each(CASES)("%s refuses a token, a link or any key the copy does not know", (name, level) => {
    const schema = TEMPLATES[name].vars;
    expect(schema.safeParse({ level, name: "Shop" }).success).toBe(true);
    expect(schema.safeParse({ level, name: "Shop", access_token: "copy-token-1" }).success).toBe(false);
    expect(schema.safeParse({ level, link: "https://app.example.test/x" }).success).toBe(false);
    expect(schema.safeParse({ name: "Shop" }).success).toBe(false);
  });

  it("the escalation says it is a reminder after the first step and the first notice does not", () => {
    const first = TEMPLATES.needs_human.render("en", "", { level: "escalation_0", name: "Shop" });
    const later = TEMPLATES.needs_human.render("en", "", { level: "escalation_3", name: "Shop" });
    expect([
      first.subject === later.subject,
      /reminder/i.test(first.subject),
      /reminder/i.test(later.subject),
    ]).toEqual([false, false, true]);
  });
});

describe("no text promises that a late post goes out by itself", () => {
  it.each(["token_expiry", "reconnect_deadline"] as const)(
    "the %s mail says that a post whose time passes meanwhile waits for an answer",
    (name) => {
      const vars = { name: "Shop Page 1", days: 7, level: "7d" };
      expect(TEMPLATES[name].render("en", "", vars).text).toContain("your answer");
      expect(TEMPLATES[name].render("ar", "", vars).text).toContain("قرارك");
    },
  );
});

describe("the mail about a published post", () => {
  it("says on how many of the post's channels it went out", () => {
    const vars = { level: "d1798000000", name: "Autumn sale", published: 2, channels: 3, post_id: "p9" };
    expect(TEMPLATES.post_published.render("en", "", vars).text).toContain("on 2 of 3 channels");
    expect(TEMPLATES.post_published.render("ar", "", vars).text).toContain("على 2 من أصل 3 من القنوات");
  });
});

describe("a mail that explains a reason", () => {
  it.each([
    ["held_media", "held_media", "held"],
    ["approval_no_approver", "approval_nobody_can_decide", "s0"],
  ] as const)("%s says the catalogue's words for %s in both languages", (name, code, level) => {
    for (const [locale, texts] of [
      ["en", ENGLISH],
      ["ar", ARABIC],
    ] as const) {
      const { text } = TEMPLATES[name].render(locale, "", { level, name: "Shop" });
      expect(text).toContain(texts[code].message);
      expect(text).toContain(texts[code].next_step);
    }
  });
});

describe("the mail about a post nobody can approve", () => {
  it.each([
    ["en", ENGLISH],
    ["ar", ARABIC],
  ] as const)("is the entry's two texts and nothing before them (%s)", (locale, texts) => {
    const { message, next_step } = texts.approval_nobody_can_decide;
    const { text } = TEMPLATES.approval_no_approver.render(locale, "", { level: "s0" });
    expect(text).toBe(`${message} ${next_step}\n`);
  });
});

describe("the mail that reminds an approver", () => {
  it("is its own text in both languages and has no link", () => {
    const vars = { level: "due", post_id: "p9", step: 1 };
    const en = TEMPLATES.approval_reminder.render("en", "", vars);
    const ar = TEMPLATES.approval_reminder.render("ar", "", vars);
    expect(en.text).toContain("still waiting for your approval");
    expect(ar.text).toContain("ينتظر موافقتك");
    for (const part of [en.subject, en.text, ar.subject, ar.text]) expect(part).not.toMatch(/https?:/);
  });
});

describe("the mail about a failed or late operation", () => {
  it.each([
    ["operation_failed", undefined, "could not be published"],
    ["operation_failed", "edit", "so the post is there as it was"],
    ["operation_failed", "delete", "could not be deleted, so it is still there"],
    ["operation_missed", undefined, "was not published in time"],
    ["operation_missed", "edit", "was not tried in time, so the post is there as it was"],
    ["operation_missed", "delete", "was not tried in time, so it is still there"],
  ] as const)("%s of kind %s says what is still there", (name, kind, words) => {
    const vars = { level: "failed", name: "Shop Page 1", ...(kind ? { operation_kind: kind } : {}) };
    expect(TEMPLATES[name].render("en", "", vars).text).toContain(words);
    expect(TEMPLATES[name].render("ar", "", vars).text).not.toBe(
      TEMPLATES[name].render("ar", "", { level: "failed", name: "other" }).text,
    );
  });
});

describe("the mail about late proof", () => {
  it("says in both languages that a replacement was stopped, and only when one was", () => {
    const vars = { level: "late_evidence", name: "Shop Page 1" };
    const stopped = { ...vars, replacement_stopped: true };
    const { operation_late_evidence: mail } = TEMPLATES;
    expect(mail.render("en", "", stopped).text).toBe(
      "A post to \u2068Shop Page 1\u2069 was confirmed after its time. The replacement was stopped, so it is not sent twice.\n",
    );
    expect(mail.render("ar", "", stopped).text).toBe(
      "تأكّد نشر منشور على القناة \u2068Shop Page 1\u2069 بعد موعده. أوقفنا النسخة البديلة حتى لا يُنشر مرتين.\n",
    );
    expect(mail.render("en", "", vars).text).toContain("Open the post to see what happened.");
  });
});

describe("the invitation", () => {
  const render = (locale: "en" | "ar", role: string) =>
    TEMPLATES.invitation.render(locale, LINK, { workspaceName: "Copy Room 1", role });

  it.each([
    ["en", "editor", "Editor"],
    ["ar", "editor", "محرّر"],
    ["en", "approver", "Approver"],
    ["ar", "viewer", "مشاهد"],
    ["en", "member", "Member"],
    ["ar", "member", "عضو"],
    ["en", "billing", "Billing"],
    ["ar", "billing", "الفوترة"],
  ] as const)("in %s names the built-in role %s as %s", (locale, role, label) => {
    expect(render(locale, role).text).toContain(`${FSI}${label}${PDI}`);
  });

  it.each(["en", "ar"] as const)(
    "in %s shows a custom role as written and isolates it, dropping any direction mark inside it",
    (locale) => {
      expect(render(locale, "seo-lead").text).toContain(`${FSI}seo-lead${PDI}`);
      expect(render(locale, `seo${PDI}-lead`).text).toContain(`${FSI}seo-lead${PDI}`);
    },
  );

  it.each(["en", "ar"] as const)(
    "in %s names a custom role by the name its workspace gave it, never by its key, on one line",
    (locale) => {
      const key = "custom_0f1e2d3c4b5a69788796a5b4c";
      const { text } = TEMPLATES.invitation.render(locale, LINK, {
        workspaceName: "Copy Room 1",
        role: key,
        roleName: `Social\n\nreviewer${PDI}`,
      });
      expect(text).toContain(`${FSI}Social reviewer${PDI}`);
      expect(text).not.toContain(key);
      expect(text.trim().split(/\n{2,}/)).toHaveLength(3);
    },
  );

  it.each(["en", "ar"] as const)(
    "in %s isolates the workspace name in subject and text and starts the subject with no bidi mark",
    (locale) => {
      const { subject, text } = render(locale, "editor");
      expect([subject, text].every((part) => part.includes(`${FSI}Copy Room 1${PDI}`))).toBe(true);
      expect(subject).not.toMatch(/^\p{Bidi_Control}/u);
    },
  );
});

describe("the mail language", () => {
  it.each([
    ["ar", "ar"],
    ["ar-EG,en;q=0.8", "ar"],
    ["en;q=0.5, ar;q=0.9", "ar"],
    ["en-GB,ar;q=0.9", "en"],
    ["fr, de", "en"],
    ["fr, ar;q=0.3", "ar"],
    ["", "en"],
  ])("Accept-Language %j gives %s", (header, locale) => {
    expect(requestLocale(new Headers({ "accept-language": header }))).toBe(locale);
  });

  it("a request with no headers, or none at all, gives en", () => {
    expect([requestLocale(new Headers()), requestLocale(undefined)]).toEqual(["en", "en"]);
  });

  it.each([
    ["ar", "ar"],
    ["en", "en"],
    ["fr", "en"],
    ["AR", "en"],
  ])("a stored locale %s is sent as %s", (stored, locale) => {
    expect(mailLocale(stored)).toBe(locale);
  });
});
