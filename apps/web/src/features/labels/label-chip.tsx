import { useLingui } from "@lingui/react/macro";
import { LabelTag } from "../../ui/tag";
import type { Colour } from "./label-data";

// Full class names, so the stylesheet scan finds each one.
const DOT: Record<Colour, string> = {
  red: "bg-label-red",
  orange: "bg-label-orange",
  green: "bg-label-green",
  teal: "bg-label-teal",
  blue: "bg-label-blue",
  purple: "bg-label-purple",
  pink: "bg-label-pink",
  grey: "bg-label-grey",
};

/** The colour of a label as a dot. It is decoration: the name always sits beside it. */
export function ColourDot({ colour, large = false }: { colour: Colour; large?: boolean }) {
  return (
    <span
      aria-hidden="true"
      data-colour={colour}
      className={`inline-block shrink-0 rounded-pill ${large ? "size-6" : "size-2"} ${DOT[colour]}`}
    />
  );
}

/** A label or a campaign: the dot and the name, which is always shown and reads in its own direction. */
export function LabelChip({ name, colour }: { name: string; colour: Colour }) {
  return <LabelTag data-testid="label-chip" name={name} dot={<ColourDot colour={colour} />} />;
}

/** The name of each colour for a person, in the page's language. */
export function useColourNames(): Record<Colour, string> {
  const { t } = useLingui();
  return {
    red: t({ id: "labels.colour.red", message: "Red" }),
    orange: t({ id: "labels.colour.orange", message: "Orange" }),
    green: t({ id: "labels.colour.green", message: "Green" }),
    teal: t({ id: "labels.colour.teal", message: "Teal" }),
    blue: t({ id: "labels.colour.blue", message: "Blue" }),
    purple: t({ id: "labels.colour.purple", message: "Purple" }),
    pink: t({ id: "labels.colour.pink", message: "Pink" }),
    grey: t({ id: "labels.colour.grey", message: "Grey" }),
  };
}
