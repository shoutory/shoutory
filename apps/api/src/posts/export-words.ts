// What the errors column of an exported file says, in the two languages the app is read in.
export const EXPORT_LANGUAGES = ["en", "ar"] as const;
export type ExportLanguage = (typeof EXPORT_LANGUAGES)[number];

const EN = {
  head: "Not here: ",
  between: "; ",
  too_long:
    "The import will refuse this row for its length, and the whole file with it, until the row is shortened or removed.",
  thread: "the later posts of the thread",
  first_comment: "the first comment written as its own part",
  language: "the language of the channel's version",
  crop: "the cropping of a file",
  descriptions: "the different descriptions of the files",
  card: "the link preview",
  kind: "the kind of post",
  settings: "some channel settings",
  label: "a label whose name holds a semicolon",
  ai_mark: "the AI mark",
};

const AR: typeof EN = {
  head: "غير موجود هنا: ",
  between: "؛ ",
  too_long: "سيرفض الاستيراد هذا الصف لطوله، ويرفض معه الملف كله، إلى أن يُقصَّر الصف أو يُحذف.",
  thread: "بقية منشورات السلسلة",
  first_comment: "التعليق الأول المكتوب جزءًا مستقلًا",
  language: "لغة نسخة القناة",
  crop: "قص أحد الملفات",
  descriptions: "الأوصاف المختلفة للملفات",
  card: "معاينة الرابط",
  kind: "نوع المنشور",
  settings: "بعض إعدادات القناة",
  label: "وسم في اسمه فاصلة منقوطة",
  ai_mark: "علامة الذكاء الاصطناعي",
};

export const EXPORT_WORDS: Record<ExportLanguage, typeof EN> = { en: EN, ar: AR };

export type Lost = Exclude<keyof typeof EN, "head" | "between" | "too_long">;
