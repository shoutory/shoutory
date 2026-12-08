import type { ReactNode } from "react";

// A user-chosen name inside a sentence of the other direction would reorder the words around it; isolating it keeps
// the sentence readable, and a direction mark inside the name could end the isolation early, so the name keeps none.
export const isolate = (value: string) =>
  `${String.fromCodePoint(0x2068)}${value.replaceAll(/\p{Bidi_Control}/gu, "")}${String.fromCodePoint(0x2069)}`;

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
