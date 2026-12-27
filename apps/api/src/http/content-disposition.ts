// Kept in both forms of RFC 6266: a plain ASCII name for an old client, and the whole name encoded by RFC 8187.
const NOT_PLAIN = /[^ !#-.0-[\]-~]/g;
const NOT_IN_A_NAME = /[\p{Cc}\p{Cf}]/gu;
const LEFT_BY_THE_ENCODER = /['()*]/g;

const encoded = (name: string): string =>
  encodeURIComponent(name).replace(
    LEFT_BY_THE_ENCODER,
    (sign) => `%${sign.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/** The header that makes a browser save a download under this name: no path, no control character. */
export function attachmentNamed(fileName: string): string {
  const last = fileName.split(/[/\\]/).at(-1) ?? "";
  const name = last.replace(NOT_IN_A_NAME, "").toWellFormed().trim() || "file";
  return `attachment; filename="${name.replace(NOT_PLAIN, "_")}"; filename*=UTF-8''${encoded(name)}`;
}
