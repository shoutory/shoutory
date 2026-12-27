import { i18n } from "@lingui/core";
import type { ReactNode } from "react";

// A user-chosen name inside a sentence of the other direction would reorder the words around it; isolating it keeps
// the sentence readable, and a direction mark inside the name could end the isolation early, so the name keeps none.
export const isolate = (value: string) =>
  `${String.fromCodePoint(0x2068)}${value.replaceAll(/\p{Bidi_Control}/gu, "")}${String.fromCodePoint(0x2069)}`;

/** A list inside a sentence, joined as the reader's language joins one. */
export const listOf = (parts: readonly string[]) =>
  new Intl.ListFormat(i18n.locale, { type: "unit", style: "short" }).format(parts);

// Not inside a `DirText`: that takes its direction from the first name, and would turn an Arabic list round.
/** A list of names people chose, each kept apart from the words around it. */
export const nameList = (names: readonly string[]) => listOf(names.map(isolate));

/** What a repeated control acts on, said to assistive technology only, so two such controls never share a name. */
export function SrName({ children }: { children: ReactNode }) {
  return (
    <span className="sr-only">
      {" "}
      <DirText>{children}</DirText>
    </span>
  );
}

export function DirText({
  children,
  lang,
  dir = "auto",
}: {
  children: ReactNode;
  lang?: string;
  dir?: "ltr" | "rtl" | "auto";
}) {
  return (
    <bdi dir={dir} lang={lang}>
      {children}
    </bdi>
  );
}
