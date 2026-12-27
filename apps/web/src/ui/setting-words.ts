import { useLingui } from "@lingui/react/macro";

/** The words for the settings and the values the app knows, one table for every screen that names them. */
export function useSettingWords() {
  const { t } = useLingui();
  const names: Record<string, string> = {
    embed_link: t({ id: "composer.setting.embed_link", message: "Embed link" }),
    embed_text: t({ id: "composer.setting.embed_text", message: "Embed text" }),
    embed_title: t({ id: "composer.setting.embed_title", message: "Embed title" }),
    sensitive: t({ id: "composer.setting.sensitive", message: "Mark files as sensitive" }),
    spoiler_text: t({ id: "composer.setting.spoiler_text", message: "Content warning" }),
    visibility: t({ id: "composer.setting.visibility", message: "Who can see it" }),
  };
  const visibility: Record<string, string> = {
    default: t({ id: "composer.setting.value.default", message: "Your account's default" }),
    public: t({ id: "composer.setting.value.public", message: "Everyone" }),
    unlisted: t({ id: "composer.setting.value.unlisted", message: "Everyone, not in public lists" }),
    private: t({ id: "composer.setting.value.private", message: "Followers only" }),
  };
  return {
    /** The name of whichever setting a platform marks as its content warning. */
    warning: t({ id: "composer.setting.spoiler_text", message: "Content warning" }),
    name: (key: string): string | undefined => (Object.hasOwn(names, key) ? names[key] : undefined),
    // Only the values of an enumeration are words; any other value is a person's own text.
    value: (key: string, value: string): string | undefined =>
      key === "visibility" && Object.hasOwn(visibility, value) ? visibility[value] : undefined,
  };
}
