import { Fragment } from "react";

// The last line of the README's quick start: it runs from the folder those lines leave the operator in.
const ADMIN_LINK_COMMAND = "docker compose -f docker/compose.yml run --rm shoutory admin link";

/**
 * The command that prints an admin link, as it is typed on the server; it is the same in every language. With
 * `forAccount` it is the way back in for an admin, whose address takes the place of the word in brackets.
 */
export function AdminCommand({ forAccount = false }: { forAccount?: boolean }) {
  const words = `${ADMIN_LINK_COMMAND}${forAccount ? " --email <address>" : ""}`.split(" ");
  return (
    <code dir="ltr" translate="no" className="self-start font-mono text-sm">
      {words.map((word, at) => (
        // Held whole, or a line would break after a hyphen; the spaces between stay the only places to break.
        // biome-ignore lint/suspicious/noArrayIndexKey: the words are fixed and a word may come twice.
        <Fragment key={at}>
          {at === 0 ? null : " "}
          <span className="whitespace-nowrap">{word}</span>
        </Fragment>
      ))}
    </code>
  );
}
