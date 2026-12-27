import { createContext, useState } from "react";
import { type Doc, type Issue, variantKey } from "./composer-data";

type Place = Pick<Issue, "channelId" | "variant" | "key">;

interface HeldLink extends Place {
  text: string;
}

export const heldAt = ({ variant, key }: Place) => `${variant} ${key}`;

interface Held {
  links: Readonly<Record<string, HeldLink>>;
  /** Keeps a text that is not a link out of the draft, where nothing can send it; `null` lets go of it. */
  hold: (place: Place, text: string | null) => void;
}

export const HeldLinks = createContext<Held>({ links: {}, hold: () => undefined });

/** Lives above the channel tabs, so a held text outlasts its field. */
export function useHeldLinks(): Held {
  const [links, setLinks] = useState<Held["links"]>({});
  const hold: Held["hold"] = (place, text) =>
    setLinks((now) => {
      const { [heldAt(place)]: _old, ...rest } = now;
      return text === null ? rest : { ...rest, [heldAt(place)]: { ...place, text } };
    });
  return { links, hold };
}

/** A field that shows another text than the draft holds stops the sending, which would send the draft's. */
export const heldIssues = (doc: Doc, links: Held["links"]): Issue[] =>
  Object.values(links)
    .filter((one) => doc.variants.some((variant) => variantKey(variant) === one.variant))
    .map(({ channelId, variant, key }) => ({ channelId, variant, key, reason: "link_invalid" }));
