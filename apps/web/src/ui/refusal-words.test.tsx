import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { closeApp, mount } from "../../test/support/app";
import { ApiError } from "../http/client";
import { keyWords, loadReasonWords, refusalText } from "../i18n/reason-words";
import { ErrorPanel } from "./error-panel";

afterEach(closeApp);

const refused = (code: ApiError["code"], reason?: string, status = 409) =>
  new ApiError(code, status, "req-1", reason ? { details: { reason } } : {});

const GENERAL = {
  en: "We could not finish this, and we do not know why yet. Check whether it was done, then contact the person who runs Shoutory with the request id.",
  ar: keyText("internal_error"),
};

function keyText(key: string) {
  return () => {
    const words = keyWords(key);
    return words ? `${words.message} ${words.next_step}` : "";
  };
}

const ROWS = [
  [
    "a reason",
    refused("conflict", "post_removed"),
    "This post was removed, so its remaining parts cannot be sent. Copy its text into a new post.",
    "أُزيل هذا المنشور، فلا يمكن إرسال أجزائه الباقية. انسخ نصه إلى منشور جديد.",
  ],
  [
    "a code with no reason",
    refused("not_found", undefined, 404),
    "This was not found. It may have been deleted. Check the address, or ask a person who has access.",
    "لم نعثر على ما طلبته. ربما حُذف. تحقق من العنوان، أو اسأل من لديه صلاحية الوصول.",
  ],
  [
    "an unknown reason, by its code",
    refused("limit_reached", "a_reason_of_a_newer_server"),
    "A limit has been reached. Remove one you no longer use, or try again later.",
    "بلغتَ الحد الأقصى. احذف ما لم تعد تستخدمه، أو حاول لاحقًا.",
  ],
  [
    "a file's reject reason",
    refused("validation_failed", "corrupt", 400),
    "The file is damaged and cannot be read. Export it again, then upload it.",
    "الملف تالف ولا يمكن قراءته. صدّره من جديد ثم ارفعه.",
  ],
] as const;

describe.each(["en", "ar"] as const)("the words of a refusal (%s)", (locale) => {
  beforeAll(() => loadReasonWords(locale));

  it.each(ROWS)("takes %s", (_name, error, en, ar) => {
    const host = mount(<ErrorPanel what="It did not happen" error={error} />, locale);
    expect(host.textContent).toContain(locale === "en" ? en : ar);
  });

  it("finds an issue by its field and code", () => {
    mount(<span />, locale);
    expect(keyWords("parts.too_long")?.next_step).toBe(
      locale === "en" ? "Shorten that part." : "اختصر ذلك الجزء.",
    );
    expect(keyWords("parts.no_such_code")).toBeUndefined();
  });

  it.each([
    ["a code this build does not know", new ApiError("invalid_response", 409)],
    ["an answer with no body", new ApiError("invalid_response", 502)],
  ])("says the general sentence for %s, never a code", (_name, error) => {
    const host = mount(<ErrorPanel what="It did not happen" error={error} />, locale);
    const general = locale === "en" ? GENERAL.en : GENERAL.ar();
    expect(general).not.toBe("");
    expect(host.textContent).toContain(general);
    expect(host.textContent).not.toMatch(/invalid_response|internal_error/);
  });

  it("lets a screen's own words stand in place of the entry's", () => {
    const error = refused("conflict", "post_removed");
    const host = mount(<ErrorPanel what="It did not happen" meaning="Own words." error={error} />, locale);
    expect(host.textContent).toContain("Own words.");
    expect(host.textContent).not.toContain(keyWords("post_removed")?.message);
    expect(refusalText(error, "Own words.")).toBe("Own words.");
  });
});
