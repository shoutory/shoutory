// The links an answer holds, a bare address too: a reader's app makes one of `new.example/b`. Every part of the
// pattern is bounded or starts where no other start can, so it reads a hostile answer once.

const END = String.raw`[^\s<>\[\]{}"'\x60|]*`;
// An address with any scheme counts wherever it starts, `http` and `https` with one slash too (a browser adds the
// other), and one with `//` alone where no word runs into it. Else a host of two labels or more whose last is letters
// or a punycode label: it does not start inside a word, a path or a mail address (an ellipsis is no part of one), is
// not the name before an `@`, and may be closed by underscores. It ends where the Latin letters and digits end, since
// many scripts put no space after a word.
const WITH_SCHEME = String.raw`(?:[a-z][a-z0-9+.-]{0,30}:\/\/|https?:\/|(?<![a-z0-9:\/])\/\/)${END}`;
const HOST = String.raw`(?:[\p{L}\p{N}_-]{1,63}\.)+(?:xn--[a-z0-9-]{1,59}|[a-z]{2,63})`;
const NOT_AFTER = String.raw`(?![a-z0-9@-]|_+[a-z0-9@-]|\.[a-z0-9_]|:\/\/|(?<=\.https?):\/)`;
const BARE = String.raw`(?<![\p{L}\p{N}_@\/-])(?<!(?<!\.)\.)${HOST}${NOT_AFTER}(?::\d{1,5})?(?:[\/?#]${END})?`;
const LINK = new RegExp(`${WITH_SCHEME}|${BARE}`, "giu");

const PUNCTUATION: ReadonlySet<string> = new Set(".,;:!?،؛؟*_~");

// One pass from the end: a closing bracket stays only where the address opened one.
function trimmed(found: string): string {
  let unopened = found.split(")").length - found.split("(").length;
  let end = found.length;
  for (; end > 0; end -= 1) {
    const last = found.charAt(end - 1);
    if (last === ")" && unopened > 0) unopened -= 1;
    else if (!PUNCTUATION.has(last)) break;
  }
  // The underscores that open an emphasis are no part of the host.
  return found.slice(0, end).replace(/^_+/, "");
}

/** An address without its scheme, its host in lower case: how two spellings of one address are told. */
function sameAs(link: string): string {
  const bare = link.replace(/^(?:https?:\/{1,2}|(?:[a-z][a-z0-9+.-]*:)?\/\/)/i, "");
  const path = bare.search(/[/?#]/);
  return path === -1 ? bare.toLowerCase() : bare.slice(0, path).toLowerCase() + bare.slice(path);
}

const linksOf = (text: string): string[] => Array.from(text.matchAll(LINK), (found) => trimmed(found[0]));

/** The links of `answer` that `known` does not hold, each once, as the answer first spells it. */
export function newLinksOf(answer: string, known: string): string[] {
  const seen = new Set(linksOf(known).map(sameAs));
  return linksOf(answer).filter((link) => {
    const address = sameAs(link);
    if (address === "" || seen.has(address)) return false;
    seen.add(address);
    return true;
  });
}
